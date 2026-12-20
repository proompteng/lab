import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { universe as macroSwingUniverse } from '@/src/strategy/macro-swing-growth/policy'
import { Side } from '@/tools/macro-canary-runner/alpaca'
import { Mode, TimeInForce } from '@/tools/macro-canary-runner/contract'
import { limitCents, planRebalance } from '@/tools/macro-canary-runner/planner'
import { parseOptions as parseCanaryOptions } from '@/tools/macro-canary-runner/runner'
import { etfs as canaryEtfs } from '@/tools/macro-canary-runner/signals'
import {
  buildDailyMetaAllocationPlan,
  learnMacroSwingGrowthShadow,
  type MacroSwingGrowthShadowReceipt,
} from '@/tools/multi-account-daily-sleeves/macro-swing-growth-shadow'
import { parseOptions as parseV3Options } from '@/tools/multi-account-daily-sleeves/runner'

const makeSwingReceipt = (overrides: {
  signalSession: string
  executionSession: string
  weights: readonly number[]
  signalCloses: readonly number[]
  receiptSha256: string
}): MacroSwingGrowthShadowReceipt => ({
  schemaVersion: 'bayn.macro-swing-growth-shadow-receipt.v1',
  mode: 'shadow',
  policyHash: 'a'.repeat(64),
  snapshotSha256: 'b'.repeat(64),
  signalSession: overrides.signalSession,
  signalCloseAt: `${overrides.signalSession}T21:00:00.000Z`,
  executionSession: overrides.executionSession,
  executionOpenAt: `${overrides.executionSession}T14:30:00.000Z`,
  timestamp: `${overrides.signalSession}T22:00:00.000Z`,
  grossWeight: overrides.weights.reduce((sum, w) => sum + w, 0),
  etfWeight: overrides.weights.slice(0, 8).reduce((sum, w) => sum + w, 0),
  growthStockWeight: overrides.weights.slice(8).reduce((sum, w) => sum + w, 0),
  cashWeight: Math.max(0, 1 - overrides.weights.reduce((sum, w) => sum + w, 0)),
  activePositions: [],
  weights: overrides.weights,
  signalCloses: overrides.signalCloses,
  receiptSha256: overrides.receiptSha256,
})

describe('macro-swing-growth-shadow', () => {
  test('tracks multi-session shadow NAV, 5bp costs, excess return vs SPY, Sharpe, and idempotency', () => {
    const weights = macroSwingUniverse.map((_, idx) => (idx === 0 ? 0.4 : idx === 8 ? 0.2 : idx === 6 ? 0.3 : 0))
    const baseCloses = macroSwingUniverse.map(() => 100)

    const r1 = makeSwingReceipt({
      signalSession: '2026-12-14',
      executionSession: '2026-12-15',
      weights,
      signalCloses: baseCloses,
      receiptSha256: '1'.repeat(64),
    })
    const s1 = learnMacroSwingGrowthShadow(null, r1, '2026-12-15T01:20:00.000Z', 'rev1')
    expect(s1).not.toBeNull()
    // First session pays initial entry cost (0.90 turnover * 2.5bp = -0.000225)
    expect(s1!.report.observations).toBe(1)
    expect(s1!.report.latestDailyNetReturn).toBeCloseTo(-0.9 * (5 / 20_000), 10)

    // Idempotent on same session
    const s1Dup = learnMacroSwingGrowthShadow(s1!.track, r1, '2026-12-15T01:25:00.000Z', 'rev1')
    expect(s1Dup?.track).toEqual(s1!.track)

    // Session 2: NVDA (idx 8) +5%, SPY (idx 0) +1%, IEF (idx 6) +0.5%
    const closes2 = macroSwingUniverse.map((_, idx) => (idx === 0 ? 101 : idx === 8 ? 105 : idx === 6 ? 100.5 : 100))
    const r2 = makeSwingReceipt({
      signalSession: '2026-12-15',
      executionSession: '2026-12-16',
      weights,
      signalCloses: closes2,
      receiptSha256: '2'.repeat(64),
    })
    const s2 = learnMacroSwingGrowthShadow(s1!.track, r2, '2026-12-16T01:20:00.000Z', 'rev1')
    expect(s2).not.toBeNull()
    // Gross return = 0.4*0.01 + 0.2*0.05 + 0.3*0.005 = 0.004 + 0.010 + 0.0015 = 0.0155, zero turnover
    expect(s2!.report.latestDailyNetReturn).toBeCloseTo(0.0155, 10)
    expect(s2!.report.cumulativeExcessReturnVsSpy).toBeGreaterThan(0)

    // Add 4 more sessions to verify annualizedSharpe activates at 5+ observations
    let track = s2!.track
    let lastReport = s2!.report
    for (let day = 16; day <= 19; day++) {
      const factor = 1 + (day - 15) * 0.006
      const closes = macroSwingUniverse.map((_, idx) => (idx === 8 ? 105 * factor : 101 * (1 + (day - 15) * 0.002)))
      const rec = makeSwingReceipt({
        signalSession: `2026-12-${day}`,
        executionSession: `2026-12-${day + 1}`,
        weights,
        signalCloses: closes,
        receiptSha256: String(day % 10).repeat(64),
      })
      const next = learnMacroSwingGrowthShadow(track, rec, `2026-12-${day + 1}T01:20:00.000Z`, 'rev1')
      expect(next).not.toBeNull()
      track = next!.track
      lastReport = next!.report
    }
    expect(lastReport.observations).toBe(6)
    expect(lastReport.annualizedSharpe).not.toBeNull()
    expect(lastReport.annualizedSharpe!).toBeGreaterThan(0)
  })

  test('buildDailyMetaAllocationPlan applies CPPI drawdown guard and two-tier water-filling', () => {
    const snapshot = buildDailyMetaAllocationPlan({
      sessionDate: '2026-12-18',
      computedAt: '2026-12-19T01:20:00.000Z',
      macroV3EquityCents: 1_002_928,
      macroCanaryEquityCents: 1_005_000,
      swingGrowthReport: null,
    })
    expect(snapshot).not.toBeNull()
    expect(snapshot!.plan.experimentAllocatedMicros).toBe('100000')
    expect(snapshot!.plan.promotedAllocatedMicros).toBe('900000')
    expect(snapshot!.plan.allocatedMicros).toBe('1000000')

    // Decayed shadow sleeve receives zero allocation
    const decayed = buildDailyMetaAllocationPlan({
      sessionDate: '2026-12-18',
      computedAt: '2026-12-19T01:20:00.000Z',
      macroV3EquityCents: 1_000_000,
      macroCanaryEquityCents: 1_000_000,
      swingGrowthReport: {
        mode: 'shadow',
        policyHash: 'a'.repeat(64),
        session: '2026-12-18',
        executionSession: '2026-12-21',
        observations: 25,
        nav: 0.78,
        cumulativeReturn: -0.22,
        spyCumulativeReturn: 0.02,
        cumulativeExcessReturnVsSpy: -0.24,
        maxDrawdown: 0.22,
        annualizedSharpe: -1.1,
        annualizedCagr: -0.5,
        latestDailyNetReturn: -0.02,
        latestGrossWeight: 0.9,
        latestGrowthStockWeight: 0.2,
        activePositionCount: 5,
        historyHash: 'c'.repeat(64),
      },
    })
    expect(decayed).not.toBeNull()
    expect(decayed!.plan.experimentAllocatedMicros).toBe('0')
    expect(decayed!.plan.promotedAllocatedMicros).toBe('1000000')
  })

  test('daily runners accept --catchup-unfilled-buys and --collar-bps and deploy stranded idle cash buy-only', () => {
    const canaryOpts = parseCanaryOptions(['--output', 'out.json', '--catchup-unfilled-buys', '--collar-bps', '50'])
    expect(Result.isSuccess(canaryOpts)).toBe(true)
    if (Result.isSuccess(canaryOpts)) {
      expect(canaryOpts.success.catchupUnfilledBuys).toBe(true)
      expect(canaryOpts.success.collarBp).toBe(50)
    }

    const v3Opts = parseV3Options(['--output', 'out.json', '--catchup-unfilled-buys', '--collar-bps', '50'])
    expect(Result.isSuccess(v3Opts)).toBe(true)
    if (Result.isSuccess(v3Opts)) {
      expect(v3Opts.success.catchupUnfilledBuys).toBe(true)
      expect(v3Opts.success.collarBp).toBe(50)
    }

    // Verify limitCents with 50 bps collar vs default 15 bps
    expect(limitCents(100_000_000, Side.Buy, 50)).toBe(10_050)
    expect(limitCents(100_000_000, Side.Sell, 50)).toBe(9_950)
    expect(limitCents(100_000_000, Side.Buy)).toBe(10_015)

    // Verify MacroCanary buy-only catch-up deploys stranded cash on non-review session without selling
    const targets = canaryEtfs.map((symbol) => ({
      symbol,
      weight: symbol === 'UUP' ? 0.5 : symbol === 'SHY' ? 0.3 : symbol === 'IEF' ? 0.2 : 0,
    }))
    const rawBars = canaryEtfs.map((symbol) => ({
      symbol,
      bar: { t: '2026-12-18T05:00:00Z', o: 100, h: 100, l: 100, c: 100, v: 1000 },
    }))
    const snapshot = {
      account: {
        id: '11111111-1111-1111-1111-111111111111',
        status: 'ACTIVE' as const,
        currency: 'USD' as const,
        equity: '10000.00',
        cash: '6000.00',
        buying_power: '6000.00',
        account_blocked: false,
        trading_blocked: false,
        trade_suspended_by_user: false,
      },
      positions: [
        { symbol: 'UUP', side: 'long' as const, qty: '20', qty_available: '20', market_value: '2000.00' },
        { symbol: 'SHY', side: 'long' as const, qty: '20', qty_available: '20', market_value: '2000.00' },
      ],
      openOrders: [],
    }
    const plan = planRebalance(
      snapshot,
      {
        mode: Mode.Shadow,
        tif: TimeInForce.ImmediateOrCancel,
        excludeSymbols: [],
        capitalBudgetCents: 1_000_000,
        catchupUnfilledBuys: true,
        collarBp: 50,
        output: 'restate-state',
      },
      '2026-12-21',
      false, // non-review day!
      targets,
      rawBars,
    )
    expect(Result.isSuccess(plan)).toBe(true)
    if (Result.isSuccess(plan)) {
      expect(plan.success.rebalanceDue).toBe(true)
      expect(plan.success.collarBp).toBe(50)
      expect(plan.success.orders.length).toBeGreaterThan(0)
      expect(plan.success.orders.every(({ request }) => request.side === Side.Buy)).toBe(true)
      expect(plan.success.orders.every(({ request }) => request.limit_price === '100.50')).toBe(true)
    }
  })
})
