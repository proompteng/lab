import { expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  calculateExactEquityFeesMicros,
  decodeJevReversalPolicy,
  jevReversalPolicyHash,
  marketNeutral200ReversalPolicy,
  marketNeutralOpenCloseReversalPolicy,
  selectEodOverextensionCandidates,
  selectFailedBreakoutSweepCandidates,
  selectOpeningGapOvershootCandidates,
  simulateJevReversalSession,
  v52StrictReversalPolicy,
  v52StrictReversalPolicyHash,
  type JevReversalBar,
  type JevReversalPolicy,
} from './reversal-policy'

const MICROS = 1_000_000n

const bar = (
  minute: number,
  openMicros: bigint,
  highMicros: bigint,
  lowMicros: bigint,
  closeMicros: bigint,
  volume: bigint = 10_000n,
): JevReversalBar => ({
  minute,
  openMicros: openMicros.toString(),
  highMicros: highMicros.toString(),
  lowMicros: lowMicros.toString(),
  closeMicros: closeMicros.toString(),
  volume: volume.toString(),
})

const universe12 = [
  'AAPL',
  'AMD',
  'AMZN',
  'AVGO',
  'COHR',
  'GOOGL',
  'INTC',
  'IWM',
  'META',
  'MRVL',
  'MSFT',
  'MU',
] as const

const buildPriorCloseMap = (): Map<string, bigint> => new Map(universe12.map((symbol) => [symbol, 100n * MICROS]))

const buildGapTriggerBars = (gapsUsd: readonly number[]): Map<string, Map<number, JevReversalBar>> => {
  const out = new Map<string, Map<number, JevReversalBar>>()
  universe12.forEach((symbol, index) => {
    const open = BigInt(Math.round((100 + (gapsUsd[index] ?? 0)) * 1_000_000))
    const m = new Map<number, JevReversalBar>()
    m.set(0, bar(0, open, open + 500_000n, open - 500_000n, open))
    out.set(symbol, m)
  })
  return out
}

test('decodes frozen presets deterministically and fails closed on invalid policies', () => {
  for (const preset of [
    v52StrictReversalPolicy,
    marketNeutral200ReversalPolicy,
    marketNeutralOpenCloseReversalPolicy,
  ]) {
    expect(Result.isSuccess(decodeJevReversalPolicy(preset))).toBe(true)
  }
  const hash1 = Result.getOrThrow(jevReversalPolicyHash(v52StrictReversalPolicy))
  const hash2 = Result.getOrThrow(jevReversalPolicyHash(v52StrictReversalPolicy))
  expect(hash1).toBe(v52StrictReversalPolicyHash)
  expect(hash1).toBe('53bebcd6b7ad2a674f9af362ac5956754d2022437c16f6ff482b44e4d4fe8510')
  expect(hash1).toBe(hash2)
  expect(hash1).toMatch(/^[a-f0-9]{64}$/)

  const badDelay: JevReversalPolicy = {
    ...v52StrictReversalPolicy,
    openingGap: { ...v52StrictReversalPolicy.openingGap, entryMinute: 20, exitMinute: 15 },
  }
  expect(Result.isFailure(decodeJevReversalPolicy(badDelay))).toBe(true)
  expect(Result.isFailure(decodeJevReversalPolicy({ ...v52StrictReversalPolicy, extraField: true }))).toBe(true)
})

test('opening gap overshoot picks balanced market-neutral pairs respecting cluster caps and skips without prior day', () => {
  // AAPL(-5), AMZN(-4), GOOGL(-3) are all MEGACAP_TECH: cap 2 must pick AAPL & AMZN, then skip GOOGL for AMD(-2).
  const gaps = [-5, -2, -4, 4, 3, -3, 2, 1, 0, 0.5, -0.5, 5]
  const triggerBars = buildGapTriggerBars(gaps)
  const priorCloses = buildPriorCloseMap()

  const skipped = selectOpeningGapOvershootCandidates({
    priorCloseBySymbolMicros: new Map(),
    triggerBarsBySymbol: triggerBars,
    eodExitMinute: 385,
    policy: v52StrictReversalPolicy,
  })
  expect(skipped).toEqual([])

  const selected = selectOpeningGapOvershootCandidates({
    priorCloseBySymbolMicros: priorCloses,
    triggerBarsBySymbol: triggerBars,
    eodExitMinute: 385,
    policy: v52StrictReversalPolicy,
  })
  expect(selected.map((c) => `${c.side}:${c.symbol}:${c.entryMinute}:${c.maxExitMinute}`)).toEqual([
    'LONG:AAPL:2:15',
    'LONG:AMZN:2:15',
    'SHORT:MU:2:15',
    'SHORT:AVGO:2:15',
  ])

  // Tied gap scores must still select disjoint symbols across long and short legs.
  const tiedBars = buildGapTriggerBars(universe12.map(() => 0))
  const tiedSelected = selectOpeningGapOvershootCandidates({
    priorCloseBySymbolMicros: priorCloses,
    triggerBarsBySymbol: tiedBars,
    eodExitMinute: 385,
    policy: v52StrictReversalPolicy,
  })
  expect(tiedSelected.length).toBe(4)
  expect(new Set(tiedSelected.map((c) => c.symbol)).size).toBe(4)

  // Requesting more pairs per side than half the available universe fails closed to [].
  const oversizedPolicy: JevReversalPolicy = {
    ...v52StrictReversalPolicy,
    openingGap: { ...v52StrictReversalPolicy.openingGap, pairsPerSide: 7 },
  }
  expect(
    selectOpeningGapOvershootCandidates({
      priorCloseBySymbolMicros: priorCloses,
      triggerBarsBySymbol: tiedBars,
      eodExitMinute: 385,
      policy: oversizedPolicy,
    }),
  ).toEqual([])

  // Delay pushing opening-gap entry at or past exitMinute must be rejected.
  expect(
    selectOpeningGapOvershootCandidates({
      priorCloseBySymbolMicros: priorCloses,
      triggerBarsBySymbol: triggerBars,
      eodExitMinute: 385,
      policy: v52StrictReversalPolicy,
      extraDelayMinutes: 13,
    }),
  ).toEqual([])
})

test('failed breakout sweep rejects solo adverse selection, admits breadth>=2, checks wick/range, and is lookahead invariant', () => {
  const buildSweepMap = (
    symbols: readonly string[],
    wickLowMicros: bigint,
  ): Map<string, Map<number, JevReversalBar>> => {
    const out = new Map<string, Map<number, JevReversalBar>>()
    for (const symbol of symbols) {
      const m = new Map<number, JevReversalBar>()
      for (let k = 0; k < 60; k += 1) {
        m.set(k, bar(k, 100n * MICROS, 100_100_000n, 99_900_000n, 100n * MICROS))
      }
      // Sweep below prior low (99.90) to wickLowMicros and reclaim close above 99.90.
      m.set(60, bar(60, 99_950_000n, 100_050_000n, wickLowMicros, 99_950_000n))
      out.set(symbol, m)
    }
    return out
  }

  // Solo sweep (breadth=1) must be rejected.
  const solo = selectFailedBreakoutSweepCandidates({
    signalMinute: 60,
    triggerBarsBySymbol: buildSweepMap(['NVDA'], 99_600_000n),
    eodExitMinute: 385,
    policy: v52StrictReversalPolicy,
  })
  expect(solo).toEqual([])

  // Dual sweep (breadth=2) with 45bp range and 77.8% lower wick must be admitted.
  const baseBars = buildSweepMap(['NVDA', 'AMD'], 99_600_000n)
  const dual = selectFailedBreakoutSweepCandidates({
    signalMinute: 60,
    triggerBarsBySymbol: baseBars,
    eodExitMinute: 385,
    policy: v52StrictReversalPolicy,
  })
  expect(dual.map((c) => `${c.side}:${c.symbol}:${c.entryMinute}:${c.maxExitMinute}`)).toEqual([
    'LONG:AMD:61:90',
    'LONG:NVDA:61:90',
  ])

  // Insufficient range (<20bp) rejected even with breadth=2.
  const tiny = selectFailedBreakoutSweepCandidates({
    signalMinute: 60,
    triggerBarsBySymbol: buildSweepMap(['NVDA', 'AMD'], 99_890_000n),
    eodExitMinute: 385,
    policy: v52StrictReversalPolicy,
  })
  expect(tiny).toEqual([])

  // SHORT resistance rejection sweep (breadth=2).
  const shortMap = new Map<string, Map<number, JevReversalBar>>()
  for (const symbol of ['AAPL', 'MSFT']) {
    const m = new Map<number, JevReversalBar>()
    for (let k = 0; k < 60; k += 1) {
      m.set(k, bar(k, 100n * MICROS, 100_100_000n, 99_900_000n, 100n * MICROS))
    }
    m.set(60, bar(60, 100_050_000n, 100_400_000n, 99_950_000n, 100_050_000n))
    shortMap.set(symbol, m)
  }
  const shortCands = selectFailedBreakoutSweepCandidates({
    signalMinute: 60,
    triggerBarsBySymbol: shortMap,
    eodExitMinute: 385,
    policy: v52StrictReversalPolicy,
  })
  expect(shortCands.map((c) => `${c.side}:${c.symbol}`)).toEqual(['SHORT:AAPL', 'SHORT:MSFT'])

  // Outside bar breaching both extremes must still emit SHORT when only upper wick qualifies.
  const outsideMap = new Map<string, Map<number, JevReversalBar>>()
  for (const symbol of ['AAPL', 'MSFT']) {
    const m = new Map<number, JevReversalBar>()
    for (let k = 0; k < 60; k += 1) {
      m.set(k, bar(k, 100n * MICROS, 100_100_000n, 99_900_000n, 100n * MICROS))
    }
    m.set(60, bar(60, 100n * MICROS, 102n * MICROS, 99_890_000n, 100n * MICROS))
    outsideMap.set(symbol, m)
  }
  const outsideCands = selectFailedBreakoutSweepCandidates({
    signalMinute: 60,
    triggerBarsBySymbol: outsideMap,
    eodExitMinute: 385,
    policy: v52StrictReversalPolicy,
  })
  expect(outsideCands.map((c) => `${c.side}:${c.symbol}`)).toEqual(['SHORT:AAPL', 'SHORT:MSFT'])

  // Zero-lookahead future perturbation invariance: altering bars > 60 must not change bar 60 selection.
  const perturbed = buildSweepMap(['NVDA', 'AMD'], 99_600_000n)
  perturbed.get('NVDA')?.set(61, bar(61, 50n * MICROS, 51n * MICROS, 49n * MICROS, 50n * MICROS))
  perturbed.get('AMD')?.set(120, bar(120, 200n * MICROS, 205n * MICROS, 195n * MICROS, 201n * MICROS))
  const dualPerturbed = selectFailedBreakoutSweepCandidates({
    signalMinute: 60,
    triggerBarsBySymbol: perturbed,
    eodExitMinute: 385,
    policy: v52StrictReversalPolicy,
  })
  expect(dualPerturbed).toEqual(dual)
})

test('EOD overextension skips half-days and picks balanced pairs on regular sessions', () => {
  const bars = new Map<string, Map<number, JevReversalBar>>()
  universe12.forEach((symbol, index) => {
    const m = new Map<number, JevReversalBar>()
    m.set(0, bar(0, 100n * MICROS, 100_100_000n, 99_900_000n, 100n * MICROS))
    m.set(120, bar(120, 100n * MICROS, BigInt(101 + index) * MICROS, 99n * MICROS, BigInt(100 + index) * MICROS))
    bars.set(symbol, m)
  })

  expect(
    selectEodOverextensionCandidates({
      triggerBarsBySymbol: bars,
      eodExitMinute: 205,
      policy: v52StrictReversalPolicy,
    }),
  ).toEqual([])

  const selected = selectEodOverextensionCandidates({
    triggerBarsBySymbol: bars,
    eodExitMinute: 385,
    policy: v52StrictReversalPolicy,
  })
  expect(selected.map((c) => `${c.side}:${c.symbol}:${c.entryMinute}:${c.maxExitMinute}`)).toEqual([
    'LONG:AAPL:340:385',
    'LONG:AMD:340:385',
    'SHORT:MU:340:385',
    'SHORT:MSFT:340:385',
  ])
})

test('exact equity fee schedule enforces Q4 2026 TAF waiver and pre-Q4 per-order TAF cap', () => {
  const q4 = calculateExactEquityFeesMicros({
    date: '2026-12-01',
    sellNotionalMicros: 100_000n * MICROS,
    sellOrderShares: [500n],
    totalShares: 1_000n,
  })
  expect(q4.secMicros).toBe(2_060_000n)
  expect(q4.tafMicros).toBe(0n)
  expect(q4.catMicros).toBe(10_000n)
  expect(q4.totalMicros).toBe(2_070_000n)

  const sep = calculateExactEquityFeesMicros({
    date: '2026-09-25',
    sellNotionalMicros: 100_000n * MICROS,
    sellOrderShares: [500n, 100_000n],
    totalShares: 101_000n,
  })
  // 500 * 195 = 97,500 micros; 100,000 * 195 capped at 9,790,000 micros; sum = 9,887,500 -> ceil to $0.01 = 9,890,000.
  expect(sep.tafMicros).toBe(9_890_000n)
  expect(sep.catMicros).toBe(310_000n)
})

test('session replay enforces participation caps, openMinute deferral, stop-before-gap, cooldown, and exact parity hash', () => {
  const triggerBars = new Map<string, Map<number, JevReversalBar>>()
  const execBars = new Map<string, Map<number, JevReversalBar>>()
  for (const symbol of ['NVDA', 'AMD']) {
    const tMap = new Map<number, JevReversalBar>()
    const eMap = new Map<number, JevReversalBar>()
    for (let k = 0; k < 60; k += 1) {
      tMap.set(k, bar(k, 100n * MICROS, 100_100_000n, 99_900_000n, 100n * MICROS, 10_000n))
      eMap.set(k, bar(k, 100n * MICROS, 100_100_000n, 99_900_000n, 100n * MICROS, 10_000n))
    }
    tMap.set(60, bar(60, 99_950_000n, 100_050_000n, 99_600_000n, 99_950_000n, 10_000n))
    // Entry bar 61 has low volume=1000, while prior 5m avg (bars 56..60) is 10000 -> 15% cap=1500;
    // notional cap = floor(37500_000_000 / 100_020_000) = 374 shares. No lookahead into bar 61 volume.
    eMap.set(61, bar(61, 100n * MICROS, 100_200_000n, 99_900_000n, 100_100_000n, 1_000n))
    for (let k = 62; k <= 91; k += 1) {
      eMap.set(k, bar(k, 100_100_000n, 100_600_000n, 100n * MICROS, 100_500_000n, 10_000n))
    }
    triggerBars.set(symbol, tMap)
    execBars.set(symbol, eMap)
  }

  const run1 = Result.getOrThrow(
    simulateJevReversalSession({
      date: '2026-12-01',
      openingEquityMicros: 100_000n * MICROS,
      eodExitMinute: 385,
      priorCloseBySymbolMicros: new Map(),
      triggerBarsBySymbol: triggerBars,
      executionBarsBySymbol: execBars,
      policy: v52StrictReversalPolicy,
    }),
  )
  // Perturbing entry bar 61's closing volume must not alter the opening-price fill or receipt.
  const execBarsVolPert = new Map([...execBars.entries()].map(([sym, m]) => [sym, new Map(m)]))
  execBarsVolPert.get('NVDA')?.set(61, bar(61, 100n * MICROS, 100_200_000n, 99_900_000n, 100_100_000n, 100n))
  const run2 = Result.getOrThrow(
    simulateJevReversalSession({
      date: '2026-12-01',
      openingEquityMicros: 100_000n * MICROS,
      eodExitMinute: 385,
      priorCloseBySymbolMicros: new Map(),
      triggerBarsBySymbol: triggerBars,
      executionBarsBySymbol: execBarsVolPert,
      policy: v52StrictReversalPolicy,
    }),
  )

  expect(run1.receipt.receiptHash).toBe(run2.receipt.receiptHash)
  expect(run1.receipt.receiptHash).toBe('2c69808441c38d6585a19386a9b3143f7fcd67cf20da73df1ae51683c0ddb856')
  expect(run1.trades.length).toBe(2)
  // Entry: ceil(100_000_000 * 10002 / 10000) = 100_020_000
  // Exit at bar 90 close: floor(100_500_000 * 9998 / 10000) = 100_479_900
  // PnL per share = 459_900 micros; 374 shares = 172_002_600 micros per trade; total = 344_005_200
  expect(run1.trades[0]?.shares).toBe('374')
  expect(run1.trades[0]?.entryPriceMicros).toBe('100020000')
  expect(run1.trades[0]?.exitPriceMicros).toBe('100479900')
  expect(run1.trades[0]?.exitMinute).toBe(90)
  expect(run1.receipt.grossPnlMicros).toBe('344005200')
  // Sell notional = 748 * 100_479_900 = 75_158_965_200 -> SEC = ceil(75158965200*206 / 1e11)*1e4 = 1_550_000
  // CAT = ceil(1496*3 / 1e4)*1e4 = 10_000; TAF = 0 (Q4 2026); Total fees = 1_560_000
  expect(run1.receipt.secFeeMicros).toBe('1550000')
  expect(run1.receipt.tafFeeMicros).toBe('0')
  expect(run1.receipt.catFeeMicros).toBe('10000')
  expect(run1.receipt.feeMicros).toBe('1560000')
  expect(run1.receipt.netPnlMicros).toBe('342445200')

  // Missing exit bars through session end must fail closed rather than dropping the unclosed position.
  const truncatedExec = new Map([...execBars.entries()].map(([sym, m]) => [sym, new Map(m)]))
  const nvdaTrunc = truncatedExec.get('NVDA')
  if (nvdaTrunc !== undefined) {
    for (let k = 90; k <= 91; k += 1) nvdaTrunc.delete(k)
  }
  const unclosed = simulateJevReversalSession({
    date: '2026-12-01',
    openingEquityMicros: 100_000n * MICROS,
    eodExitMinute: 385,
    priorCloseBySymbolMicros: new Map(),
    triggerBarsBySymbol: triggerBars,
    executionBarsBySymbol: truncatedExec,
    policy: v52StrictReversalPolicy,
  })
  expect(Result.isFailure(unclosed)).toBe(true)

  // Verify gap-through stop fill uses adverse open price when protective stop is enabled.
  const stopPolicy: JevReversalPolicy = {
    ...v52StrictReversalPolicy,
    failedBreakoutSweep: { ...v52StrictReversalPolicy.failedBreakoutSweep, protectiveStopBps: 100 },
  }
  execBars.get('NVDA')?.set(65, bar(65, 98n * MICROS, 98_500_000n, 97_500_000n, 98n * MICROS, 10_000n))
  const stopped = Result.getOrThrow(
    simulateJevReversalSession({
      date: '2026-12-01',
      openingEquityMicros: 100_000n * MICROS,
      eodExitMinute: 385,
      priorCloseBySymbolMicros: new Map(),
      triggerBarsBySymbol: triggerBars,
      executionBarsBySymbol: execBars,
      policy: stopPolicy,
    }),
  )
  const nvdaTrade = stopped.trades.find((t) => t.symbol === 'NVDA')
  expect(nvdaTrade?.exitReason).toBe('STOP')
  expect(nvdaTrade?.exitMinute).toBe(65)
  // Gap-through open 98.00 with 2bp sell slip -> floor(98_000_000 * 9998 / 10000) = 97_980_400
  expect(nvdaTrade?.exitPriceMicros).toBe('97980400')
})

test('deferred entry admission does not reserve slots prematurely under latency delay', () => {
  const triggerBars = new Map<string, Map<number, JevReversalBar>>()
  const execBars = new Map<string, Map<number, JevReversalBar>>()
  for (const symbol of ['NVDA', 'AMD', 'AAPL', 'MSFT']) {
    const tMap = new Map<number, JevReversalBar>()
    const eMap = new Map<number, JevReversalBar>()
    for (let k = 0; k < 66; k += 1) {
      tMap.set(k, bar(k, 100n * MICROS, 100_100_000n, 99_900_000n, 100n * MICROS, 10_000n))
      eMap.set(k, bar(k, 100n * MICROS, 100_100_000n, 99_900_000n, 100n * MICROS, 10_000n))
    }
    if (symbol === 'NVDA' || symbol === 'AMD') {
      tMap.set(60, bar(60, 99_950_000n, 100_050_000n, 99_600_000n, 99_950_000n, 10_000n))
    } else {
      tMap.set(61, bar(61, 99_950_000n, 100_050_000n, 99_600_000n, 99_950_000n, 10_000n))
    }
    triggerBars.set(symbol, tMap)
    execBars.set(symbol, eMap)
  }
  const delayPolicy: JevReversalPolicy = {
    ...v52StrictReversalPolicy,
    maxConcurrentPositions: 2,
    openingGap: { ...v52StrictReversalPolicy.openingGap, enabled: false },
    eodOverextension: { ...v52StrictReversalPolicy.eodOverextension, enabled: false },
    failedBreakoutSweep: {
      ...v52StrictReversalPolicy.failedBreakoutSweep,
      holdMinutes: 1,
      postExitCooldownMinutes: 0,
    },
  }
  const res = Result.getOrThrow(
    simulateJevReversalSession({
      date: '2026-12-01',
      openingEquityMicros: 100_000n * MICROS,
      eodExitMinute: 385,
      priorCloseBySymbolMicros: new Map(),
      triggerBarsBySymbol: triggerBars,
      executionBarsBySymbol: execBars,
      policy: delayPolicy,
      extraDelayMinutes: 2,
    }),
  )
  // Minutes 60 & 61 schedule disjoint 1-minute holds at minutes 63 & 64: all 4 trades must execute.
  expect(res.trades.map((t) => `${t.symbol}@${t.openMinute}->${t.exitMinute}`).sort()).toEqual([
    'AAPL@64->64',
    'AMD@63->63',
    'MSFT@64->64',
    'NVDA@63->63',
  ])
})
