import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PRECOMMITTED_RULES,
  isScheduledUsEquityEarlyClose,
  runJevEarlyExitStudy,
  runJevEarlyExitStudyFromTapes,
} from '@/tools/research/execution/jev-early-exit-study'

const ohlcv = (symbol: string, at: string, open: number, high: number, low: number, close: number, volume = 1000) => ({
  symbol,
  at,
  open,
  high,
  low,
  close,
  volume,
})

const dec18Bar = (
  symbol: string,
  hour: number,
  minute: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1000,
) =>
  ohlcv(
    symbol,
    `2026-12-18T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`,
    open,
    high,
    low,
    close,
    volume,
  )

const tapeBar = (symbol: string, at: string, low: number, high: number) => ({ symbol, at, low, high })

const makeLongTrip = (overrides: Record<string, unknown> = {}) => ({
  symbol: 'AAPL',
  side: 'LONG' as const,
  shares: 100,
  entryMicros: 10_000_000_000, // $100.00 * 100
  exitMicros: 9_950_000_000, // $99.50 * 100 (-$50.00 gross)
  stopMicros: 99_000_000, // $99.00
  stopLimitMicros: 98_900_000, // $98.90
  openedAt: '2026-12-18T14:30:00Z',
  activeAt: '2026-12-18T14:30:00Z',
  closedAt: '2026-12-18T14:40:00Z',
  ...overrides,
})

const makeShortTrip = (overrides: Record<string, unknown> = {}) => ({
  symbol: 'NVDA',
  side: 'SHORT' as const,
  shares: 100,
  entryMicros: 10_000_000_000, // $100.00 * 100
  exitMicros: 10_050_000_000, // $100.50 * 100 (-$50.00 gross)
  stopMicros: 101_000_000, // $101.00
  stopLimitMicros: 101_100_000, // $101.10
  openedAt: '2026-12-18T14:45:00Z',
  activeAt: '2026-12-18T14:45:00Z',
  closedAt: '2026-12-18T14:55:00Z',
  ...overrides,
})

const makeTape = (trips: unknown[], overrides: Record<string, unknown> = {}) => ({
  openingEquityMicros: 20_000_000_000,
  feesMicros: 2_000_000, // $2.00
  feed: 'sip' as const,
  trips,
  bars: [],
  ...overrides,
})

test('profitProtect20bp ignores favorable bar extrema, uses completed close, and fills conservatively on next minute (LONG & SHORT)', () => {
  const longTrip = makeLongTrip()
  const shortTrip = makeShortTrip()
  const bars = [
    // LONG: bar 30 high crosses +20bp ($100.20) but close stays $100.19 -> MUST NOT trigger
    dec18Bar('AAPL', 14, 30, 100.0, 100.4, 99.95, 100.19),
    // LONG: bar 31 close hits exact +20bp ($100.20) -> triggers exit on bar 32
    dec18Bar('AAPL', 14, 31, 100.15, 100.3, 100.05, 100.2),
    // LONG: bar 32 has high $100.90 (never used), open $100.25, close $100.18 -> fill at min(open, close) = $100.18
    dec18Bar('AAPL', 14, 32, 100.25, 100.9, 100.1, 100.18),

    // SHORT: bar 45 low crosses +20bp favorable ($99.80) but close stays $99.81 -> MUST NOT trigger
    dec18Bar('NVDA', 14, 45, 100.0, 100.1, 99.5, 99.81),
    // SHORT: bar 46 close hits exact +20bp favorable ($99.80) -> triggers exit on bar 47
    dec18Bar('NVDA', 14, 46, 99.9, 100.0, 99.7, 99.8),
    // SHORT: bar 47 has low $99.10 (never used), open $99.75, close $99.82 -> fill at max(open, close) = $99.82
    dec18Bar('NVDA', 14, 47, 99.75, 99.9, 99.1, 99.82),
  ]

  const report = runJevEarlyExitStudy(makeTape([longTrip, shortTrip]), bars)
  expect(report.researchOnly).toBe(true)
  expect(report.simulationOnly).toBe(true)
  expect(report.executionAuthority).toBe('none')
  expect(report.rules.profitProtectThresholdBps).toBe(PRECOMMITTED_RULES.profitProtectThresholdBps)
  expect(report.observedControl.kind).toBe('realized_execution_control')
  expect(report.simulatedCounterfactuals.profitProtect20bp.kind).toBe('offline_simulation_only')

  // Control: LONG -$50, SHORT -$50 => -$100 gross, $2 fees, turnover = (10000+9950)+(10000+10050) = 40000
  expect(report.observedControl.grossUsd).toBe(-100)
  expect(report.observedControl.turnoverUsd).toBe(40000)
  expect(report.observedControl.feesUsd).toBe(2)
  expect(report.observedControl.costs.bps0.netUsd).toBe(-102)
  expect(report.observedControl.costs.bps1.extraCostUsd).toBe(4) // 40000 * 1 / 10000
  expect(report.observedControl.costs.bps1.netUsd).toBe(-106)
  expect(report.observedControl.costs.bps2.extraCostUsd).toBe(8)
  expect(report.observedControl.costs.bps2.netUsd).toBe(-110)

  const pp = report.simulatedCounterfactuals.profitProtect20bp
  expect(pp.simulatedExits).toBe(2)
  expect(pp.retainedOriginalExits).toBe(0)
  expect(pp.trips[0]).toMatchObject({
    symbol: 'AAPL',
    simulated: true,
    decision: 'simulated_early_exit',
    triggerBarAt: '2026-12-18T14:31:00Z',
    exitBarAt: '2026-12-18T14:32:00Z',
    exitUsd: 10018,
    grossUsd: 18,
    turnoverUsd: 20018,
    exitBarAdverseOpenGap: false,
  })
  expect(pp.trips[1]).toMatchObject({
    symbol: 'NVDA',
    simulated: true,
    decision: 'simulated_early_exit',
    triggerBarAt: '2026-12-18T14:46:00Z',
    exitBarAt: '2026-12-18T14:47:00Z',
    exitUsd: 9982,
    grossUsd: 18,
    turnoverUsd: 19982,
    exitBarAdverseOpenGap: false,
  })
  // Simulated: +$18 + +$18 = +$36 gross, turnover = 40000, fees held fixed at $2
  expect(pp.grossUsd).toBe(36)
  expect(pp.turnoverUsd).toBe(40000)
  expect(pp.feesUsd).toBe(2)
  expect(pp.costs.bps0.netUsd).toBe(34)
  expect(pp.costs.bps1.extraCostUsd).toBe(4)
  expect(pp.costs.bps1.netUsd).toBe(30)
  expect(pp.costs.bps2.extraCostUsd).toBe(8)
  expect(pp.costs.bps2.netUsd).toBe(26)
  // Control net is negative so relative lift is null (explicit basis)
  expect(pp.vsControl.bps0.relativeLift).toBeNull()
  expect(pp.vsControl.bps0.relativeLiftBasis).toBe('control_net_non_positive')
  expect(pp.vsControl.bps0.netDeltaUsd).toBe(136)
})

test('timeCap5m exits on next complete minute for minute-aligned and mid-minute activeAt, and skips when past closedAt', () => {
  const alignedTrip = makeLongTrip({
    openedAt: '2026-12-18T14:30:00Z',
    activeAt: '2026-12-18T14:30:00Z',
    closedAt: '2026-12-18T14:40:00Z',
  })
  // Mid-minute activeAt 14:45:20 -> activeAt + 5m = 14:50:20
  // First full bar ending >= 14:50:20 is 14:50 (ends 14:51:00) -> exits on bar 14:51
  const midMinuteTrip = makeLongTrip({
    symbol: 'MSFT',
    openedAt: '2026-12-18T14:45:20Z',
    activeAt: '2026-12-18T14:45:20Z',
    closedAt: '2026-12-18T14:55:00Z',
  })
  // Short hold where trigger bar 15:04 exits on 15:05, which ends 15:06 > closedAt 15:05:30 -> exit_after_original_close
  const tooShortTrip = makeLongTrip({
    symbol: 'AMD',
    openedAt: '2026-12-18T15:00:00Z',
    activeAt: '2026-12-18T15:00:00Z',
    closedAt: '2026-12-18T15:05:30Z',
  })

  const bars = [
    // alignedTrip: full bars 30..39; bar 34 ends at 14:35:00 (exact 5m) -> exits on bar 35
    ...[30, 31, 32, 33, 34].map((m) => dec18Bar('AAPL', 14, m, 100.0, 100.1, 99.9, 100.05)),
    dec18Bar('AAPL', 14, 35, 100.12, 100.4, 99.95, 100.08),
    // midMinuteTrip: edge bar 45 safe (low 99.9 > stop 99), full bars 46..50, exit on 51
    ...[45, 46, 47, 48, 49, 50].map((m) => dec18Bar('MSFT', 14, m, 100.0, 100.1, 99.9, 100.05)),
    dec18Bar('MSFT', 14, 51, 100.1, 100.2, 99.9, 100.15),
    // tooShortTrip: bars 15:00..15:04
    ...[0, 1, 2, 3, 4].map((m) => dec18Bar('AMD', 15, m, 100.0, 100.1, 99.9, 100.05)),
  ]

  const report = runJevEarlyExitStudy(makeTape([alignedTrip, midMinuteTrip, tooShortTrip]), bars)
  const tc = report.simulatedCounterfactuals.timeCap5m
  expect(tc.trips[0]).toMatchObject({
    symbol: 'AAPL',
    simulated: true,
    decision: 'simulated_early_exit',
    triggerBarAt: '2026-12-18T14:34:00Z',
    exitBarAt: '2026-12-18T14:35:00Z',
    exitUsd: 10008,
  })
  expect(tc.trips[1]).toMatchObject({
    symbol: 'MSFT',
    simulated: true,
    decision: 'simulated_early_exit',
    triggerBarAt: '2026-12-18T14:50:00Z',
    exitBarAt: '2026-12-18T14:51:00Z',
    exitUsd: 10010,
  })
  expect(tc.trips[2]).toMatchObject({
    symbol: 'AMD',
    simulated: false,
    decision: 'exit_after_original_close',
    triggerBarAt: '2026-12-18T15:04:00Z',
    exitBarAt: '2026-12-18T15:05:00Z',
  })
})

test('competing stop always preempts conservatively before trigger, on trigger bar, and on exit bar', () => {
  // 1) Stop touched on earlier bar preempts later +20bp trigger
  const t1 = makeLongTrip({
    openedAt: '2026-12-18T14:30:00Z',
    activeAt: '2026-12-18T14:30:00Z',
    closedAt: '2026-12-18T14:40:00Z',
  })
  // 2) Same-bar collision: touches stop ($99.00) AND closes >= +20bp ($100.25)
  const t2 = makeLongTrip({
    symbol: 'MSFT',
    openedAt: '2026-12-18T14:45:00Z',
    activeAt: '2026-12-18T14:45:00Z',
    closedAt: '2026-12-18T14:55:00Z',
  })
  // 3) Trigger bar clean, exit bar touches stop
  const t3 = makeLongTrip({
    symbol: 'AMD',
    openedAt: '2026-12-18T15:00:00Z',
    activeAt: '2026-12-18T15:00:00Z',
    closedAt: '2026-12-18T15:10:00Z',
  })

  const bars = [
    dec18Bar('AAPL', 14, 30, 100.0, 100.1, 99.0, 100.05),
    dec18Bar('AAPL', 14, 31, 100.05, 100.4, 100.0, 100.3),
    dec18Bar('AAPL', 14, 32, 100.3, 100.4, 100.2, 100.35),

    dec18Bar('MSFT', 14, 45, 100.0, 100.3, 98.95, 100.25),
    dec18Bar('MSFT', 14, 46, 100.25, 100.4, 100.2, 100.3),

    dec18Bar('AMD', 15, 0, 100.0, 100.3, 99.9, 100.25),
    dec18Bar('AMD', 15, 1, 100.25, 100.3, 98.99, 100.2),
  ]

  const report = runJevEarlyExitStudy(makeTape([t1, t2, t3]), bars)
  const pp = report.simulatedCounterfactuals.profitProtect20bp
  expect(pp.simulatedExits).toBe(0)
  expect(pp.trips.map((t) => t.decision)).toEqual([
    'competing_stop_before_trigger',
    'competing_stop_on_trigger_bar',
    'competing_stop_on_exit_bar',
  ])
})

test('partial-minute entry uncertainty handles missing/stop-touching bars and tape.edges', () => {
  const trip = makeLongTrip({
    openedAt: '2026-12-18T14:30:15Z',
    activeAt: '2026-12-18T14:30:15Z',
    closedAt: '2026-12-18T14:35:40Z',
  })
  const fullBars = [
    dec18Bar('AAPL', 14, 31, 100.0, 100.3, 99.95, 100.25),
    dec18Bar('AAPL', 14, 32, 100.22, 100.4, 100.1, 100.3),
  ]

  // Without edges and missing containing bar -> uncertain
  const missingEdge = runJevEarlyExitStudy(makeTape([trip]), fullBars)
  expect(missingEdge.simulatedCounterfactuals.profitProtect20bp.trips[0]).toMatchObject({
    simulated: false,
    decision: 'partial_entry_stop_uncertain',
    partialEntryStopUncertain: true,
    hasPartialExitMinute: true,
  })

  // Without edges and containing bar touches stop -> uncertain
  const touchingEdgeBar = [dec18Bar('AAPL', 14, 30, 100.0, 100.1, 98.9, 100.05), ...fullBars]
  const stopBarNoEdges = runJevEarlyExitStudy(makeTape([trip]), touchingEdgeBar)
  expect(stopBarNoEdges.simulatedCounterfactuals.profitProtect20bp.trips[0]).toMatchObject({
    simulated: false,
    decision: 'partial_entry_stop_uncertain',
    partialEntryStopUncertain: true,
  })

  // Without edges and containing bar stays safely away from stop -> safe to simulate
  const cleanEdgeBar = [dec18Bar('AAPL', 14, 30, 100.0, 100.1, 99.5, 100.05), ...fullBars]
  const cleanNoEdges = runJevEarlyExitStudy(makeTape([trip]), cleanEdgeBar)
  expect(cleanNoEdges.simulatedCounterfactuals.profitProtect20bp.trips[0]).toMatchObject({
    simulated: true,
    decision: 'simulated_early_exit',
    partialEntryStopUncertain: false,
    exitUsd: 10022,
  })

  // With tape.edges: exact edge avoids stop inside a stop-touching full bar -> simulates!
  const cleanEdges = [
    { symbol: 'AAPL', openedAt: trip.openedAt, at: '2026-12-18T14:30:00Z', low: 99.6, high: 100.1, prints: 5 },
    { symbol: 'AAPL', openedAt: trip.openedAt, at: '2026-12-18T14:35:00Z', low: 100.0, high: 100.2, prints: 3 },
  ]
  const withCleanEdge = runJevEarlyExitStudy(
    makeTape([trip], { edges: cleanEdges, bars: [tapeBar('AAPL', '2026-12-18T14:30:00Z', 98.9, 100.1)] }),
    touchingEdgeBar,
  )
  expect(withCleanEdge.simulatedCounterfactuals.profitProtect20bp.trips[0]).toMatchObject({
    simulated: true,
    decision: 'simulated_early_exit',
    exitUsd: 10022,
  })

  // With tape.edges: edge itself touches stop -> competing_stop_in_entry_edge
  const stopEdges = [
    { symbol: 'AAPL', openedAt: trip.openedAt, at: '2026-12-18T14:30:00Z', low: 98.95, high: 100.1, prints: 5 },
    { symbol: 'AAPL', openedAt: trip.openedAt, at: '2026-12-18T14:35:00Z', low: 100.0, high: 100.2, prints: 3 },
  ]
  const withStopEdge = runJevEarlyExitStudy(makeTape([trip], { edges: stopEdges }), touchingEdgeBar)
  expect(withStopEdge.simulatedCounterfactuals.profitProtect20bp.trips[0]).toMatchObject({
    simulated: false,
    decision: 'competing_stop_in_entry_edge',
  })

  // With tape.edges: empty edge or out-of-bounds edge -> partial_entry_stop_uncertain
  const emptyEdges = [
    { symbol: 'AAPL', openedAt: trip.openedAt, at: '2026-12-18T14:30:00Z', low: null, high: null, prints: 0 },
    { symbol: 'AAPL', openedAt: trip.openedAt, at: '2026-12-18T14:35:00Z', low: 100.0, high: 100.2, prints: 3 },
  ]
  expect(
    runJevEarlyExitStudy(makeTape([trip], { edges: emptyEdges }), cleanEdgeBar).simulatedCounterfactuals
      .profitProtect20bp.trips[0]?.decision,
  ).toBe('partial_entry_stop_uncertain')

  const outsideEdges = [
    { symbol: 'AAPL', openedAt: trip.openedAt, at: '2026-12-18T14:30:00Z', low: 99.4, high: 100.1, prints: 5 },
    { symbol: 'AAPL', openedAt: trip.openedAt, at: '2026-12-18T14:35:00Z', low: 100.0, high: 100.2, prints: 3 },
  ]
  expect(
    runJevEarlyExitStudy(makeTape([trip], { edges: outsideEdges }), cleanEdgeBar).simulatedCounterfactuals
      .profitProtect20bp.trips[0]?.decision,
  ).toBe('partial_entry_stop_uncertain')
})

test('gaps, zero-volume exit bars, low volume, and adverse exit-bar open gaps are handled faithfully without later moves', () => {
  // Gap before trigger blocks simulation (never skips over gap)
  const gapBefore = makeLongTrip({
    openedAt: '2026-12-18T14:30:00Z',
    activeAt: '2026-12-18T14:30:00Z',
    closedAt: '2026-12-18T14:36:00Z',
  })
  // Gap on exit bar blocks simulation (never moves to bar after)
  const gapExit = makeLongTrip({
    symbol: 'MSFT',
    openedAt: '2026-12-18T14:40:00Z',
    activeAt: '2026-12-18T14:40:00Z',
    closedAt: '2026-12-18T14:46:00Z',
  })
  // Zero volume on exit bar blocks simulation
  const zeroVol = makeLongTrip({
    symbol: 'AMD',
    openedAt: '2026-12-18T14:50:00Z',
    activeAt: '2026-12-18T14:50:00Z',
    closedAt: '2026-12-18T14:56:00Z',
  })
  // Low volume (0 < vol < shares) and adverse open gap on exit bar -> simulated with both flags set
  const flaggedFill = makeLongTrip({
    symbol: 'INTC',
    openedAt: '2026-12-18T15:00:00Z',
    activeAt: '2026-12-18T15:00:00Z',
    closedAt: '2026-12-18T15:06:00Z',
  })

  const bars = [
    // gapBefore: 14:30 missing, 14:31 triggers, 14:32 present
    dec18Bar('AAPL', 14, 31, 100.0, 100.3, 99.9, 100.25),
    dec18Bar('AAPL', 14, 32, 100.25, 100.4, 100.1, 100.3),

    // gapExit: 14:40 triggers, 14:41 missing, 14:42 present
    dec18Bar('MSFT', 14, 40, 100.0, 100.3, 99.9, 100.25),
    dec18Bar('MSFT', 14, 42, 100.3, 100.4, 100.2, 100.35),

    // zeroVol: 14:50 triggers, 14:51 has volume=0
    dec18Bar('AMD', 14, 50, 100.0, 100.3, 99.9, 100.25),
    dec18Bar('AMD', 14, 51, 100.25, 100.3, 100.2, 100.25, 0),

    // flaggedFill: 15:00 closes 100.25, 15:01 opens DOWN at 100.05 with vol=50 (<100 shares)
    dec18Bar('INTC', 15, 0, 100.0, 100.3, 99.9, 100.25),
    dec18Bar('INTC', 15, 1, 100.05, 100.4, 100.0, 100.2, 50),
  ]

  const report = runJevEarlyExitStudy(makeTape([gapBefore, gapExit, zeroVol, flaggedFill]), bars)
  const pp = report.simulatedCounterfactuals.profitProtect20bp
  expect(pp.trips[0]?.decision).toBe('gap_blocks_simulation')
  expect(pp.trips[1]?.decision).toBe('gap_on_exit_bar')
  expect(pp.trips[2]?.decision).toBe('zero_volume_exit_bar')
  expect(pp.trips[3]).toMatchObject({
    simulated: true,
    decision: 'simulated_early_exit',
    exitUsd: 10005, // adverse open absorbed
    exitBarVolume: 50,
    exitBarVolumeBelowShares: true,
    exitBarAdverseOpenGap: true,
  })
  expect(pp.diagnostics.simulatedExitsWithAdverseOpenGap).toBe(1)
  expect(pp.diagnostics.simulatedExitsWithVolumeBelowShares).toBe(1)
})

test('strict causality: perturbing bars strictly after exitBarAt leaves decision and P&L identical', () => {
  const trip = makeLongTrip()
  const baseBars = [
    dec18Bar('AAPL', 14, 30, 100.0, 100.3, 99.95, 100.25),
    dec18Bar('AAPL', 14, 31, 100.22, 100.35, 100.15, 100.28),
    dec18Bar('AAPL', 14, 32, 100.28, 100.5, 100.1, 100.4),
    dec18Bar('AAPL', 14, 33, 100.4, 101.0, 99.8, 100.9),
  ]
  const perturbedBars = [
    baseBars[0]!,
    baseBars[1]!,
    // Huge crash and spike strictly after exit bar 14:31
    dec18Bar('AAPL', 14, 32, 50.0, 200.0, 10.0, 150.0),
    dec18Bar('AAPL', 14, 33, 10.0, 500.0, 5.0, 400.0),
  ]

  const r1 = runJevEarlyExitStudy(makeTape([trip]), baseBars).simulatedCounterfactuals.profitProtect20bp.trips[0]
  const r2 = runJevEarlyExitStudy(makeTape([trip]), perturbedBars).simulatedCounterfactuals.profitProtect20bp.trips[0]
  expect(r1).toEqual(r2)
})

test('US regular hours (EST & EDT) and explicit early-close skipping work correctly including edge matching', () => {
  expect(isScheduledUsEquityEarlyClose('2026-11-27')).toBe(true) // Black Friday
  expect(isScheduledUsEquityEarlyClose('2026-12-24')).toBe(true) // Thu Dec 24
  expect(isScheduledUsEquityEarlyClose('2025-07-03')).toBe(true) // Thu Jul 3
  expect(isScheduledUsEquityEarlyClose('2026-12-18')).toBe(false)

  const regularTrip = makeLongTrip({
    openedAt: '2026-12-18T14:30:00Z', // 09:30 EST
    activeAt: '2026-12-18T14:30:00Z',
    closedAt: '2026-12-18T14:35:00Z',
  })
  const blackFridayTrip = makeLongTrip({
    openedAt: '2026-11-27T14:30:10Z',
    activeAt: '2026-11-27T14:30:10Z',
    closedAt: '2026-11-27T14:35:00Z',
  })
  const overrideTrip = makeLongTrip({
    openedAt: '2026-07-15T13:30:00Z', // 09:30 EDT
    activeAt: '2026-07-15T13:30:00Z',
    closedAt: '2026-07-15T13:35:00Z',
  })
  const tape = makeTape([overrideTrip, blackFridayTrip, regularTrip], {
    edges: [
      {
        symbol: 'AAPL',
        openedAt: blackFridayTrip.openedAt,
        at: '2026-11-27T14:30:00Z',
        low: 99.8,
        high: 100.1,
        prints: 2,
      },
    ],
  })
  const bars = [
    // Outside regular hours: pre-market EST (09:29), post-market EST (16:00), pre-market EDT (09:29)
    ohlcv('AAPL', '2026-12-18T14:29:00Z', 100, 100, 100, 100),
    ohlcv('AAPL', '2026-12-18T21:00:00Z', 100, 100, 100, 100),
    ohlcv('AAPL', '2026-07-15T13:29:00Z', 100, 100, 100, 100),
    // Early-close session bars
    ohlcv('AAPL', '2026-11-27T14:30:00Z', 100, 100.1, 99.9, 100.05),
    ohlcv('AAPL', '2026-07-15T13:30:00Z', 100, 100.1, 99.9, 100.05),
    // Included regular session bars
    dec18Bar('AAPL', 14, 30, 100.0, 100.3, 99.9, 100.25),
    dec18Bar('AAPL', 14, 31, 100.25, 100.3, 100.2, 100.26),
  ]

  const report = runJevEarlyExitStudy(tape, bars, { earlyCloseDates: ['2026-07-15'] })
  expect(report.sessions.includedSessionDates).toEqual(['2026-12-18'])
  expect(report.sessions.ignoredOutsideRegularHoursOhlcvBars).toBe(3)
  expect(report.sessions.skippedEarlyCloseSessions).toEqual([
    { sessionDate: '2026-07-15', reason: 'explicit_override', tripCount: 1, ohlcvBarCount: 1 },
    { sessionDate: '2026-11-27', reason: 'scheduled_us_early_close', tripCount: 1, ohlcvBarCount: 1 },
  ])
  expect(report.feeAttributionMethod).toBe('pro_rata_control_turnover')
  expect(report.skippedEarlyCloseFeeWarning).toBe(true)
  expect(report.observedControl.trades).toBe(1)
})

test('multi-day relative lift, fee attribution, and worst leave-one-day-out (LODO)', () => {
  // 3 days with positive control net
  // Day 1 (Dec 16): control +$100, sim +$150 (+$50 delta)
  // Day 2 (Dec 17): control +$50, sim +$30 (-$20 delta)
  // Day 3 (Dec 18): control +$50, sim +$100 (+$50 delta)
  const t1 = makeLongTrip({
    openedAt: '2026-12-16T14:30:00Z',
    activeAt: '2026-12-16T14:30:00Z',
    closedAt: '2026-12-16T14:35:00Z',
    exitMicros: 10_100_000_000, // +$100
  })
  const t2 = makeLongTrip({
    openedAt: '2026-12-17T14:30:00Z',
    activeAt: '2026-12-17T14:30:00Z',
    closedAt: '2026-12-17T14:35:00Z',
    exitMicros: 10_050_000_000, // +$50
  })
  const t3 = makeLongTrip({
    openedAt: '2026-12-18T14:30:00Z',
    activeAt: '2026-12-18T14:30:00Z',
    closedAt: '2026-12-18T14:35:00Z',
    exitMicros: 10_050_000_000, // +$50
  })
  const bars = [
    ohlcv('AAPL', '2026-12-16T14:30:00Z', 100, 101.6, 99.9, 101.5),
    ohlcv('AAPL', '2026-12-16T14:31:00Z', 101.5, 101.8, 101.4, 101.6),
    ohlcv('AAPL', '2026-12-17T14:30:00Z', 100, 100.4, 99.9, 100.3),
    ohlcv('AAPL', '2026-12-17T14:31:00Z', 100.3, 100.4, 100.2, 100.35),
    ohlcv('AAPL', '2026-12-18T14:30:00Z', 100, 101.1, 99.9, 101.0),
    ohlcv('AAPL', '2026-12-18T14:31:00Z', 101.0, 101.2, 100.9, 101.1),
  ]

  // Multi-tape mode with exact per-tape $0 fees
  const multi = runJevEarlyExitStudyFromTapes(
    [makeTape([t1], { feesMicros: 0 }), makeTape([t2], { feesMicros: 0 }), makeTape([t3], { feesMicros: 0 })],
    bars,
  )
  expect(multi.feeAttributionMethod).toBe('exact_zero')
  const pp = multi.simulatedCounterfactuals.profitProtect20bp
  // Totals bps0: control = +200, arm = 150 + 30 + 100 = +280, delta = +80, relativeLift = 0.4
  expect(pp.vsControl.bps0.controlNetUsd).toBe(200)
  expect(pp.vsControl.bps0.armNetUsd).toBe(280)
  expect(pp.vsControl.bps0.netDeltaUsd).toBe(80)
  expect(pp.vsControl.bps0.relativeLift).toBeCloseTo(0.4, 10)
  expect(pp.vsControl.bps0.netMultiple).toBeCloseTo(1.4, 10)

  // LODO bps0:
  // Omit Dec 16: control=100, arm=130, delta=+30, lift=+0.3
  // Omit Dec 17: control=150, arm=250, delta=+100, lift=+2/3
  // Omit Dec 18: control=150, arm=180, delta=+30, lift=+0.2
  const lodo = pp.leaveOneDayOut?.bps0
  expect(lodo?.worstByArmNet.omittedSessionDate).toBe('2026-12-16')
  expect(lodo?.worstByArmNet.armNetUsd).toBe(130)
  expect(lodo?.worstByNetDelta.omittedSessionDate).toBe('2026-12-16') // tie +30, earliest date wins
  expect(lodo?.worstByRelativeLift?.omittedSessionDate).toBe('2026-12-18')
  expect(lodo?.worstByRelativeLift?.relativeLift).toBeCloseTo(0.2, 10)
  expect(lodo?.undefinedFoldCount).toBe(0)

  // Multi-tape mode with non-zero exact per-tape fees
  const perTape = runJevEarlyExitStudyFromTapes(
    [
      makeTape([t1], { feesMicros: 1_000_000 }),
      makeTape([t2], { feesMicros: 2_000_000 }),
      makeTape([t3], { feesMicros: 3_000_000 }),
    ],
    bars,
  )
  expect(perTape.feeAttributionMethod).toBe('exact_per_tape')
  expect(perTape.observedControl.perDay.map((d) => d.feesUsd)).toEqual([1, 2, 3])
  expect(perTape.simulatedCounterfactuals.profitProtect20bp.perDay.map((d) => d.feesUsd)).toEqual([1, 2, 3])
})

test('rejects duplicate OHLCV bars, non-minute timestamps, inverted OHLC, negative volume, overlapping trips, and unmatched edges', () => {
  const trip = makeLongTrip()
  const validBar = dec18Bar('AAPL', 14, 30, 100, 100.2, 99.8, 100.1)

  expect(() => runJevEarlyExitStudy(makeTape([trip]), [validBar, validBar])).toThrow()
  expect(() => runJevEarlyExitStudy(makeTape([trip]), [{ ...validBar, at: '2026-12-18T14:30:15Z' }])).toThrow()
  expect(() => runJevEarlyExitStudy(makeTape([trip]), [{ ...validBar, low: 100.05 }])).toThrow()
  expect(() => runJevEarlyExitStudy(makeTape([trip]), [{ ...validBar, high: 100.05 }])).toThrow()
  expect(() => runJevEarlyExitStudy(makeTape([trip]), [{ ...validBar, volume: -1 }])).toThrow()
  expect(() => runJevEarlyExitStudy(makeTape([trip, trip]), [validBar])).toThrow()
  expect(() =>
    runJevEarlyExitStudy(
      makeTape([trip], {
        edges: [
          { symbol: 'AAPL', openedAt: trip.openedAt, at: '2026-12-18T14:30:00Z', low: 99.9, high: 100.1, prints: 1 },
        ],
      }),
      [validBar],
    ),
  ).toThrow()
  // Duplicate session dates across tapes rejected
  expect(() => runJevEarlyExitStudyFromTapes([makeTape([trip]), makeTape([makeShortTrip()])], [validBar])).toThrow()
  // Mixed feeds across tapes rejected
  expect(() =>
    runJevEarlyExitStudyFromTapes(
      [
        makeTape([trip], { feed: 'sip' }),
        makeTape(
          [
            makeShortTrip({
              openedAt: '2026-12-17T14:45:00Z',
              activeAt: '2026-12-17T14:45:00Z',
              closedAt: '2026-12-17T14:55:00Z',
            }),
          ],
          { feed: 'iex' },
        ),
      ],
      [validBar],
    ),
  ).toThrow()
})

test('CLI smoke test supports --help, single-tape, and multi-tape invocations with SHA-256 digests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bayn-early-exit-test-'))
  try {
    const script = join(import.meta.dir, 'jev-early-exit-study.ts')
    const help = Bun.spawnSync(['bun', script, '--help'])
    expect(help.exitCode).toBe(0)
    expect(help.stdout.toString('utf8')).toContain('Usage:')

    const t1Path = join(dir, 't1.json')
    const t2Path = join(dir, 't2.json')
    const ohlcvPath = join(dir, 'ohlcv.json')

    const t1 = makeTape([makeLongTrip()])
    const t2 = makeTape([
      makeLongTrip({
        openedAt: '2026-12-17T14:30:00Z',
        activeAt: '2026-12-17T14:30:00Z',
        closedAt: '2026-12-17T14:35:00Z',
      }),
    ])
    const bars = [
      dec18Bar('AAPL', 14, 30, 100.0, 100.3, 99.9, 100.25),
      dec18Bar('AAPL', 14, 31, 100.25, 100.35, 100.2, 100.3),
    ]
    writeFileSync(t1Path, JSON.stringify(t1))
    writeFileSync(t2Path, JSON.stringify(t2))
    writeFileSync(ohlcvPath, JSON.stringify(bars))

    const single = Bun.spawnSync(['bun', script, t1Path, ohlcvPath])
    expect(single.exitCode).toBe(0)
    const singleJson = JSON.parse(single.stdout.toString('utf8'))
    expect(singleJson.tapeSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(singleJson.ohlcvSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(singleJson.simulationOnly).toBe(true)
    expect(singleJson.executionAuthority).toBe('none')

    const multi = Bun.spawnSync(['bun', script, '--ohlcv', ohlcvPath, t1Path, t2Path])
    expect(multi.exitCode).toBe(0)
    const multiJson = JSON.parse(multi.stdout.toString('utf8'))
    expect(multiJson.tapeSha256s).toHaveLength(2)
    expect(multiJson.ohlcvSha256).toMatch(/^[a-f0-9]{64}$/)
    expect(multiJson.tapeCount).toBe(2)
    expect(multiJson.sessions.includedSessionDates).toEqual(['2026-12-17', '2026-12-18'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
