import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { replayMacroSwingGrowthReturns } from '@/src/strategy/macro-swing-growth/planner'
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
  signalOpens?: readonly number[]
  signalCloses: readonly number[]
  priorSignalCloses?: readonly number[]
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
  signalOpens: overrides.signalOpens ?? overrides.signalCloses,
  signalCloses: overrides.signalCloses,
  priorSignalCloses: overrides.priorSignalCloses ?? overrides.signalCloses,
  receiptSha256: overrides.receiptSha256,
})

describe('macro-swing-growth-shadow', () => {
  test('settles shadow returns at declared next-session open matching replayMacroSwingGrowthReturns, tracks Sharpe/CAGR beyond 252 sessions, and is idempotent', () => {
    const weights = macroSwingUniverse.map((_, idx) =>
      idx === 0 ? 0.35 : idx >= 8 && idx <= 11 ? 0.05 : idx === 6 ? 0.3 : 0,
    )
    const baseCloses = macroSwingUniverse.map(() => 100)

    const r1 = makeSwingReceipt({
      signalSession: '2026-12-14',
      executionSession: '2026-12-15',
      weights,
      signalOpens: baseCloses,
      signalCloses: baseCloses,
      receiptSha256: '1'.repeat(64),
    })
    const s1 = learnMacroSwingGrowthShadow(null, r1, '2026-12-15T01:20:00.000Z', 'rev1')
    expect(s1).not.toBeNull()
    // Session 1 starts flat in cash and stores weights for the next open
    expect(s1!.report.observations).toBe(0)
    expect(s1!.report.nav).toBe(1)
    expect(s1!.report.latestDailyNetReturn).toBe(0)
    expect(s1!.track.cash).toBe(1)

    // Idempotent on same session
    const s1Dup = learnMacroSwingGrowthShadow(s1!.track, r1, '2026-12-15T01:25:00.000Z', 'rev1')
    expect(s1Dup?.track).toEqual(s1!.track)

    // Session 2: opens gap up +0.5% on NVDA, closes at +5% NVDA, +1% SPY, +0.5% IEF
    const opens2 = macroSwingUniverse.map((_, idx) => (idx === 8 ? 100.5 : 100))
    const closes2 = macroSwingUniverse.map((_, idx) =>
      idx === 0 ? 101 : idx >= 8 && idx <= 11 ? 105 : idx === 6 ? 100.5 : 100,
    )
    const r2 = makeSwingReceipt({
      signalSession: '2026-12-15',
      executionSession: '2026-12-16',
      weights,
      signalOpens: opens2,
      signalCloses: closes2,
      priorSignalCloses: baseCloses,
      receiptSha256: '2'.repeat(64),
    })
    const s2 = learnMacroSwingGrowthShadow(s1!.track, r2, '2026-12-16T01:20:00.000Z', 'rev1')
    expect(s2).not.toBeNull()
    expect(s2!.report.observations).toBe(1)
    expect(s2!.report.cumulativeExcessReturnVsSpy).toBeGreaterThan(0)

    // Verify exact parity with replayMacroSwingGrowthReturns on open-to-close execution + 6-pass cost solver
    const opens3 = macroSwingUniverse.map((_, idx) => (idx === 8 ? 105.2 : idx === 0 ? 101.1 : 100.5))
    const closes3 = macroSwingUniverse.map((_, idx) => (idx === 8 ? 106.5 : idx === 0 ? 101.4 : 100.6))
    const r3 = makeSwingReceipt({
      signalSession: '2026-12-16',
      executionSession: '2026-12-17',
      weights,
      signalOpens: opens3,
      signalCloses: closes3,
      priorSignalCloses: closes2,
      receiptSha256: '3'.repeat(64),
    })
    const s3 = learnMacroSwingGrowthShadow(s2!.track, r3, '2026-12-17T01:20:00.000Z', 'rev1')
    expect(s3).not.toBeNull()

    // Add a dummy 3rd replay bar with zero target to avoid terminal exit cost on bar 2 of replay
    const replay = replayMacroSwingGrowthReturns({
      universe: macroSwingUniverse,
      weights: [weights, weights, macroSwingUniverse.map(() => 0)],
      opens: [opens2, opens3, closes3],
      closes: [closes2, closes3, closes3],
      roundTripBps: 5,
    })
    expect(Result.isSuccess(replay)).toBe(true)
    if (Result.isSuccess(replay)) {
      expect(s2!.report.latestDailyNetReturn).toBeCloseTo(replay.success[0]!, 12)
      expect(s3!.report.latestDailyNetReturn).toBeCloseTo(replay.success[1]!, 12)
    }

    // Advance 258 more sessions (>252) to verify Sharpe activates and CAGR uses unbounded totalSessions
    let track = s3!.track
    let lastReport = s3!.report
    let prevCloses: readonly number[] = closes3
    const startMs = Date.parse('2026-12-17T00:00:00.000Z')
    for (let step = 0; step < 258; step++) {
      const sessionDate = new Date(startMs + step * 86_400_000).toISOString().slice(0, 10)
      const execDate = new Date(startMs + (step + 1) * 86_400_000).toISOString().slice(0, 10)
      const openFactor = 1 + (step + 1) * 0.0004
      const closeFactor = 1 + (step + 1) * 0.0005
      const opens = macroSwingUniverse.map((_, idx) => (idx === 8 ? 106.5 * openFactor : 101.4 * openFactor))
      const closes = macroSwingUniverse.map((_, idx) => (idx === 8 ? 106.5 * closeFactor : 101.4 * closeFactor))
      const rec = makeSwingReceipt({
        signalSession: sessionDate,
        executionSession: execDate,
        weights,
        signalOpens: opens,
        signalCloses: closes,
        priorSignalCloses: prevCloses,
        receiptSha256: String(step % 10).repeat(64),
      })
      const next = learnMacroSwingGrowthShadow(track, rec, `${execDate}T01:20:00.000Z`, 'rev1')
      expect(next).not.toBeNull()
      track = next!.track
      lastReport = next!.report
      prevCloses = closes
    }
    expect(track.observations.length).toBe(252)
    expect(track.totalSessions).toBe(260)
    expect(lastReport.observations).toBe(260)
    expect(lastReport.annualizedSharpe).not.toBeNull()
    expect(lastReport.annualizedCagr).not.toBeNull()
    expect(lastReport.annualizedCagr!).toBeCloseTo(track.nav ** (252 / 260) - 1, 12)

    // Missed session must fail closed (never execute stale weights on a later open)
    const skipped = learnMacroSwingGrowthShadow(
      track,
      makeSwingReceipt({
        signalSession: '2027-09-15',
        executionSession: '2027-09-16',
        weights,
        signalOpens: prevCloses,
        signalCloses: prevCloses,
        priorSignalCloses: prevCloses,
        receiptSha256: '9'.repeat(64),
      }),
      '2027-09-16T01:20:00.000Z',
      'rev1',
    )
    expect(skipped).toBeNull()

    // 2-for-1 split in BarAdjustment.All basis must preserve exact NAV continuity (zero fictitious loss)
    const splitPriorCloses = prevCloses.map((c, idx) => (idx === 8 ? c / 2 : c))
    const splitNextSession = track.expectedExecutionSession
    const splitExecSession = new Date(Date.parse(`${splitNextSession}T00:00:00.000Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10)
    const splitRes = learnMacroSwingGrowthShadow(
      track,
      makeSwingReceipt({
        signalSession: splitNextSession,
        executionSession: splitExecSession,
        weights,
        signalOpens: splitPriorCloses,
        signalCloses: splitPriorCloses,
        priorSignalCloses: splitPriorCloses,
        receiptSha256: '8'.repeat(64),
      }),
      `${splitExecSession}T01:20:00.000Z`,
      'rev1',
    )
    expect(splitRes).not.toBeNull()
    expect(splitRes!.track.observations[splitRes!.track.observations.length - 1]!.dailyGrossReturn).toBeCloseTo(0, 12)
    expect(splitRes!.report.latestDailyNetReturn).toBeCloseTo(0, 5)
  })

  test('buildDailyMetaAllocationPlan applies CPPI drawdown guard and two-tier water-filling', () => {
    // Missing or non-positive equity on either account must return null (never fabricate equity)
    expect(
      buildDailyMetaAllocationPlan({
        sessionDate: '2026-12-18',
        computedAt: '2026-12-19T01:20:00.000Z',
        macroV3EquityCents: null,
        macroCanaryEquityCents: 1_005_000,
        swingGrowthReport: null,
      }),
    ).toBeNull()
    expect(
      buildDailyMetaAllocationPlan({
        sessionDate: '2026-12-18',
        computedAt: '2026-12-19T01:20:00.000Z',
        macroV3EquityCents: 1_002_928,
        macroCanaryEquityCents: 0,
        swingGrowthReport: null,
      }),
    ).toBeNull()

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
