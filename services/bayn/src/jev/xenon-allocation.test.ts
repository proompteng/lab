import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  planXenonProtectiveBracket,
  usdToNotionalMicros,
  type XenonHistorySnapshot,
  type XenonOrderTag,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import {
  allocateXenonMarginalBasket,
  cashHurdledXenonMarginalAllocationPolicy,
  computeCausalShrunkCovariance,
  defaultXenonMarginalAllocationPolicy,
  xenonMarginalAllocationPolicyHash,
} from './xenon-allocation'

const makeOrder = (
  symbol: string,
  side: 'LONG' | 'SHORT',
  tag: XenonOrderTag,
  notionalUsd: number,
  stopBps = 150,
): XenonPlannedEnterOrder => ({
  action: 'ENTER',
  symbol,
  side,
  tag,
  notionalUsd,
  notionalMicros: usdToNotionalMicros(notionalUsd),
  stopPrice: side === 'LONG' ? 98.5 : 101.5,
  maxHoldMinutes: tag.startsWith('P2_') ? 149 : 119,
  bracketMicros: planXenonProtectiveBracket({
    symbol,
    side,
    refPriceMicros: 100_000_000n,
    stopBps,
    stopLimitSlippageBps: 20,
    entryLimitSlippageBps: 10,
  })!,
})

const makeCorrelatedHistory = (): XenonHistorySnapshot => {
  const lastSymbols = ['NVDA', 'SMH', 'QQQ', 'MSFT']
  const histCloses: number[][] = []
  const histRanges: number[][] = []
  let nvda = 140
  let smh = 445
  let qqq = 675
  let msft = 420
  for (let i = 0; i < 20; i += 1) {
    const wave = Math.sin(i * 0.9) * 0.014 + Math.cos(i * 0.4) * 0.008
    const idio = Math.sin(i * 2.1) * 0.005
    nvda *= 1 + 1.4 * wave + idio
    smh *= 1 + 1.15 * wave + 0.1 * idio
    qqq *= 1 + 0.8 * wave
    msft *= 1 + 0.9 * wave - 0.8 * idio
    histCloses.push([nvda, smh, qqq, msft])
    histRanges.push([320, 210, 120, 160])
  }
  return { histCloses, histRanges, histDvols: [], lastSymbols }
}

describe('xenon-allocation', () => {
  test('policy hashes are deterministic and strictly shadow-only', () => {
    const h1 = Result.getOrThrow(xenonMarginalAllocationPolicyHash(defaultXenonMarginalAllocationPolicy))
    const h2 = Result.getOrThrow(xenonMarginalAllocationPolicyHash(defaultXenonMarginalAllocationPolicy))
    const hCash = Result.getOrThrow(xenonMarginalAllocationPolicyHash(cashHurdledXenonMarginalAllocationPolicy))
    expect(h1).toBe(h2)
    expect(h1).not.toBe(hCash)
    expect(defaultXenonMarginalAllocationPolicy.mode).toBe('SHADOW_ONLY')
    expect(defaultXenonMarginalAllocationPolicy.grantsLiveCapitalAuthority).toBe(false)
  })

  test('causal covariance captures high SMH/QQQ correlation and shrinks toward identity', () => {
    const hist = makeCorrelatedHistory()
    const cov = computeCausalShrunkCovariance(hist, ['NVDA', 'SMH', 'QQQ'], 2_500, 50)
    expect(cov.sampleSessions).toBe(19)
    expect(cov.atrBps).toEqual([320, 210, 120])
    expect(cov.corrMicros[1]![2]!).toBeGreaterThan(600_000)
    expect(cov.corrMicros[1]![2]!).toBeLessThanOrEqual(735_000) // clipped 0.98 * (1 - 0.25) = 0.735
  })

  test('reallocates TOB-clipped SMH dollars toward deeper QQQ/NVDA inside 8% cash reserve', () => {
    const hist = makeCorrelatedHistory()
    const orders = [
      makeOrder('NVDA', 'LONG', 'P2_MID_SEMI', 36_000),
      makeOrder('SMH', 'LONG', 'P2_MID_SEMI', 36_000),
      makeOrder('QQQ', 'LONG', 'P2_MID_ETF', 45_000),
    ]
    const equityMicros = 93_005_280_000n
    const receipt = Result.getOrThrow(
      allocateXenonMarginalBasket({
        orders,
        equityMicros,
        availableCashMicros: equityMicros,
        remainingOpenRiskMicros: (equityMicros * 375n) / 10_000n,
        history: hist,
        tobDepthMicrosBySymbol: {
          NVDA: 28_000_000_000n,
          SMH: 17_855_000_000n,
          QQQ: 180_000_000_000n,
        },
        halfSpreadBpsBySymbol: { NVDA: 0.85, SMH: 2.2, QQQ: 0.4 },
      }),
    )
    expect(receipt.mode).toBe('SHADOW_ONLY')
    expect(receipt.grantsLiveCapitalAuthority).toBe(false)
    expect(receipt.tobClippedSymbols).toEqual(['NVDA', 'SMH'])
    const smh = receipt.allocatedOrders.find((o) => o.symbol === 'SMH')
    const nvda = receipt.allocatedOrders.find((o) => o.symbol === 'NVDA')
    const qqq = receipt.allocatedOrders.find((o) => o.symbol === 'QQQ')
    if (smh !== undefined) expect(smh.notionalMicros).toBeLessThanOrEqual(17_855_000_000n)
    if (nvda !== undefined) expect(nvda.notionalMicros).toBeLessThanOrEqual(28_000_000_000n)
    expect(qqq).toBeDefined()
    expect(BigInt(receipt.totalAllocatedNotionalMicros)).toBeLessThanOrEqual((equityMicros * 9_200n) / 10_000n)
    expect(receipt.cashUtilizationBps).toBeLessThanOrEqual(9_200)
    expect(receipt.diversificationRatioBps).toBeGreaterThanOrEqual(10_000)
  })

  test('F3_W1A pairs balance dollar-volatility via inverse-ATR weighting', () => {
    const hist = makeCorrelatedHistory()
    const orders = [
      makeOrder('NVDA', 'LONG', 'F3_W1A_L', 21_000, 300),
      makeOrder('MSFT', 'LONG', 'F3_W1A_L', 21_000, 300),
      makeOrder('SMH', 'SHORT', 'F3_W1A_S', 21_000, 300),
      makeOrder('QQQ', 'SHORT', 'F3_W1A_S', 21_000, 300),
    ]
    const equityMicros = 93_005_280_000n
    const receipt = Result.getOrThrow(
      allocateXenonMarginalBasket({
        orders,
        equityMicros,
        availableCashMicros: equityMicros,
        remainingOpenRiskMicros: (equityMicros * 375n) / 10_000n,
        history: hist,
      }),
    )
    const nvda = receipt.allocatedOrders.find((o) => o.symbol === 'NVDA')!
    const msft = receipt.allocatedOrders.find((o) => o.symbol === 'MSFT')!
    // NVDA has ATR 320bp vs MSFT 160bp -> MSFT should receive ~2x NVDA notional.
    expect(msft.notionalMicros).toBeGreaterThan(nvda.notionalMicros)
    expect(receipt.allocatedOrders.every((o) => o.notionalMicros % 10_000n === 0n)).toBe(true)
  })

  test('cash-hurdled policy selects Cash (Option 0) on weak P2, late P2, or F3_W1B', () => {
    const hist = makeCorrelatedHistory()
    const equityMicros = 93_005_280_000n
    const weakP2 = Result.getOrThrow(
      allocateXenonMarginalBasket({
        orders: [makeOrder('NVDA', 'LONG', 'P2_MID_SEMI', 36_000), makeOrder('QQQ', 'LONG', 'P2_MID_ETF', 45_000)],
        equityMicros,
        availableCashMicros: equityMicros,
        remainingOpenRiskMicros: (equityMicros * 375n) / 10_000n,
        history: hist,
        policy: cashHurdledXenonMarginalAllocationPolicy,
        signalMinute: 180,
        rqBps: 12,
        benchmarkAtr10Bps: 120,
        p2BasketsCompleted: 0,
      }),
    )
    expect(weakP2.allocatedOrders).toEqual([])
    expect(weakP2.bindingConstraint).toBe('CASH_HURDLE')

    const f3b = Result.getOrThrow(
      allocateXenonMarginalBasket({
        orders: [makeOrder('QQQ', 'LONG', 'F3_W1B_ETF', 45_000)],
        equityMicros,
        availableCashMicros: equityMicros,
        remainingOpenRiskMicros: (equityMicros * 375n) / 10_000n,
        history: hist,
        policy: cashHurdledXenonMarginalAllocationPolicy,
      }),
    )
    expect(f3b.allocatedOrders).toEqual([])
    expect(f3b.bindingConstraint).toBe('CASH_HURDLE')
  })

  test('fails closed on invalid equity or negative cash/risk', () => {
    const hist = makeCorrelatedHistory()
    const orders = [makeOrder('QQQ', 'LONG', 'P2_MID_ETF', 30_000)]
    expect(
      Result.isFailure(
        allocateXenonMarginalBasket({
          orders,
          equityMicros: 0n,
          availableCashMicros: 100_000_000_000n,
          remainingOpenRiskMicros: 1_000_000_000n,
          history: hist,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        allocateXenonMarginalBasket({
          orders,
          equityMicros: 100_000_000_000n,
          availableCashMicros: -1n,
          remainingOpenRiskMicros: 1_000_000_000n,
          history: hist,
        }),
      ),
    ).toBe(true)
  })

  test('regression: projection brackets unclamped candidate under extreme mu/gamma ratio', () => {
    const hist = makeCorrelatedHistory()
    const equityMicros = 93_005_280_000n
    const orders = [makeOrder('NVDA', 'LONG', 'P2_MID_SEMI', 36_000), makeOrder('QQQ', 'LONG', 'P2_MID_ETF', 45_000)]
    const receipt = Result.getOrThrow(
      allocateXenonMarginalBasket({
        orders,
        equityMicros,
        availableCashMicros: 50_000_000_000n,
        remainingOpenRiskMicros: 10_000_000_000n,
        history: hist,
        policy: {
          ...defaultXenonMarginalAllocationPolicy,
          muPriorVolMultiple: 100,
          riskAversionScale: 0.01,
        },
      }),
    )
    const budgetMicros = (50_000_000_000n * 9_200n) / 10_000n
    expect(BigInt(receipt.totalAllocatedNotionalMicros)).toBeLessThanOrEqual(budgetMicros)
    expect(receipt.allocatedOrders.length).toBeGreaterThanOrEqual(1)
  })

  test('regression: preserves mandatory F1 hedge or rejects entire directional basket', () => {
    const hist = makeCorrelatedHistory()
    const equityMicros = 93_005_280_000n
    const orders = [
      makeOrder('AAPL', 'SHORT', 'F1_MEGA_HEDGE', 30_000),
      makeOrder('NVDA', 'LONG', 'F1_DIR_SEMI', 36_000),
      makeOrder('INTC', 'LONG', 'F1_DIR_SEMI', 36_000),
      makeOrder('QQQ', 'LONG', 'F1_DIR_ETF', 45_000),
    ]
    // When hedge TOB is below minimum notional, drop the entire F1 basket (never emit unhedged directional legs).
    const dropped = Result.getOrThrow(
      allocateXenonMarginalBasket({
        orders,
        equityMicros,
        availableCashMicros: equityMicros,
        remainingOpenRiskMicros: (equityMicros * 375n) / 10_000n,
        history: hist,
        tobDepthMicrosBySymbol: { AAPL: 500_000_000n },
      }),
    )
    expect(dropped.allocatedOrders).toEqual([])
    expect(dropped.droppedReasons['NVDA']).toBe('F1_HEDGE_DROPPED')

    // When hedge is funded, the hedge leg survives alongside directional legs inside cash/risk caps.
    const hedged = Result.getOrThrow(
      allocateXenonMarginalBasket({
        orders,
        equityMicros,
        availableCashMicros: equityMicros,
        remainingOpenRiskMicros: (equityMicros * 375n) / 10_000n,
        history: hist,
      }),
    )
    expect(hedged.allocatedOrders.some((o) => o.tag === 'F1_MEGA_HEDGE')).toBe(true)

    // When all directional legs are pruned (e.g. TOB below min notional), reject orphan hedge.
    const orphan = Result.getOrThrow(
      allocateXenonMarginalBasket({
        orders,
        equityMicros,
        availableCashMicros: equityMicros,
        remainingOpenRiskMicros: (equityMicros * 375n) / 10_000n,
        history: hist,
        tobDepthMicrosBySymbol: {
          NVDA: 500_000_000n,
          INTC: 500_000_000n,
          QQQ: 500_000_000n,
        },
      }),
    )
    expect(orphan.allocatedOrders).toEqual([])
    expect(orphan.droppedReasons['AAPL']).toBe('F1_ORPHAN_HEDGE')
  })

  test('regression: rejects unpaired F3_W1A basket when TOB drops one side', () => {
    const hist = makeCorrelatedHistory()
    const equityMicros = 93_005_280_000n
    const orders = [makeOrder('NVDA', 'LONG', 'F3_W1A_L', 21_000), makeOrder('SMH', 'SHORT', 'F3_W1A_S', 21_000)]
    const receipt = Result.getOrThrow(
      allocateXenonMarginalBasket({
        orders,
        equityMicros,
        availableCashMicros: equityMicros,
        remainingOpenRiskMicros: (equityMicros * 375n) / 10_000n,
        history: hist,
        tobDepthMicrosBySymbol: { SMH: 1_000_000_000n },
      }),
    )
    expect(receipt.allocatedOrders).toEqual([])
    expect(receipt.droppedReasons['NVDA']).toBe('F3_UNPAIRED_AFTER_PRUNE')
  })
})
