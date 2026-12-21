import { expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import {
  V55_CANDIDATE_SYMBOLS,
  checkDeterministicTargetObstructionMicros,
  computeCausalSessionVwapSeriesMicros,
  computeCausalVwapMicros,
  defaultStructuralCandidatePolicy,
  extractDeterministicStructuralCandidates,
  isThreeBarSwingHigh,
  isThreeBarSwingLow,
  type ClosedMinuteBarMicros,
} from './structural-candidates'

const BASE_EPOCH_MS = Date.parse('2026-12-18T15:00:00.000Z')
const MINUTE_MS = 60_000

const makeBar = (
  idx: number,
  openUsd: number,
  highUsd: number,
  lowUsd: number,
  closeUsd: number,
  volume = 15_000n,
): ClosedMinuteBarMicros => {
  const start = BASE_EPOCH_MS + idx * MINUTE_MS
  return {
    id: `bar_${new Date(start).toISOString()}`,
    barStartMs: start,
    barEndMs: start + MINUTE_MS,
    openMicros: BigInt(Math.round(openUsd * 1_000_000)),
    highMicros: BigInt(Math.round(highUsd * 1_000_000)),
    lowMicros: BigInt(Math.round(lowUsd * 1_000_000)),
    closeMicros: BigInt(Math.round(closeUsd * 1_000_000)),
    volume,
  }
}

const makeStructured60Bars = (baseUsd = 100): ClosedMinuteBarMicros[] => {
  const bars: ClosedMinuteBarMicros[] = []
  for (let i = 0; i < 60; i++) {
    let open = baseUsd
    let high = baseUsd + 0.18
    let low = baseUsd - 0.18
    let close = baseUsd + 0.04

    // Clear 3-bar resistance swing high at i = 15
    if (i === 15) {
      open = baseUsd + 1.2
      high = baseUsd + 2.4
      low = baseUsd + 1.0
      close = baseUsd + 1.4
    }
    // Clear 3-bar unbroken support swing low at i = 30
    if (i === 30) {
      open = baseUsd - 0.4
      high = baseUsd - 0.1
      low = baseUsd - 0.95
      close = baseUsd - 0.25
    }
    // Clear tight overlapping 5-bar consolidation base at i = 52..56 (height = 0.50, measured target = baseUsd + 0.72)
    if (i >= 52 && i <= 56) {
      open = baseUsd - 0.05
      high = baseUsd + 0.22
      low = baseUsd - 0.28
      close = baseUsd + 0.08
    }
    // Clean early breakout bars i = 57..59 holding just above base high (+0.22) with ample target room (+0.44)
    if (i >= 57) {
      open = baseUsd + 0.16
      high = baseUsd + 0.34
      low = baseUsd + 0.12
      close = baseUsd + 0.28
    }
    bars.push(makeBar(i, open, high, low, close, 20_000n))
  }
  return bars
}

test('retains all 17 intraday symbols including MU with zero blacklists', () => {
  expect(V55_CANDIDATE_SYMBOLS.length).toBe(17)
  expect(V55_CANDIDATE_SYMBOLS).toContain('MU')
  expect(new Set(V55_CANDIDATE_SYMBOLS).size).toBe(17)
})

test('extracts unbroken 3-bar swing pivots and tight consolidation bases across high-vol MU within the 20ms cold-start CPU budget', () => {
  const bars = makeStructured60Bars(92.5)
  const decisionTimeMs = bars.at(-1)!.barEndMs
  const refMicros = bars.at(-1)!.closeMicros

  const startCpu = process.threadCpuUsage()
  const out = Result.getOrThrow(
    extractDeterministicStructuralCandidates({
      symbol: 'MU',
      decisionTimeMs,
      bars,
      longReferencePriceMicros: refMicros,
      shortReferencePriceMicros: refMicros,
    }),
  )
  const cpuDelta = process.threadCpuUsage(startCpu)
  const elapsedCpuMs = (cpuDelta.user + cpuDelta.system) / 1000

  expect(out.symbol).toBe('MU')
  expect(elapsedCpuMs).toBeLessThan(20)
  expect(out.candidates.length).toBeGreaterThanOrEqual(2)

  const support = out.candidates.find((c) => c.setup === 'SUPPORT_RECOVERY')
  const resistance = out.candidates.find((c) => c.setup === 'RESISTANCE_REJECTION')
  const base = out.candidates.find((c) => c.setup === 'BASE_BREAKOUT')

  expect(support).toBeDefined()
  expect(support!.facts.isStrictThreeBarPivot).toBe(true)
  expect(isThreeBarSwingLow(out.causalBars, support!.anchorStartIndex)).toBe(true)
  expect(support!.facts.stopBeyondStructure).toBe(true)
  expect(support!.facts.stopTouchedSinceStructure).toBe(false)
  expect(support!.facts.deterministicTargetObstruction).toBe('ABSENT')

  expect(resistance).toBeDefined()
  expect(resistance!.facts.isStrictThreeBarPivot).toBe(true)
  expect(isThreeBarSwingHigh(out.causalBars, resistance!.anchorStartIndex)).toBe(true)
  expect(resistance!.facts.stopBeyondStructure).toBe(true)
  expect(resistance!.facts.stopTouchedSinceStructure).toBe(false)
  expect(resistance!.facts.deterministicTargetObstruction).toBe('ABSENT')

  expect(base).toBeDefined()
  expect(base!.direction).toBe('LONG')
  expect(base!.metrics.baseBarCount).toBeGreaterThanOrEqual(3)
  expect(base!.facts.stopBeyondStructure).toBe(true)
  expect(base!.facts.stopTouchedSinceStructure).toBe(false)
  expect(base!.facts.deterministicTargetObstruction).toBe('ABSENT')
})

test('skips already-touched stops deterministically before Jev dispatch', () => {
  const bars = makeStructured60Bars(100)
  // Break the support low at bar 30 (99.05) on bar 45 (low = 98.50)
  bars[45] = makeBar(45, 99.6, 99.8, 98.5, 99.4, 25_000n)

  const out = Result.getOrThrow(
    extractDeterministicStructuralCandidates({
      symbol: 'NVDA',
      decisionTimeMs: bars.at(-1)!.barEndMs,
      bars,
      longReferencePriceMicros: bars.at(-1)!.closeMicros,
      shortReferencePriceMicros: bars.at(-1)!.closeMicros,
    }),
  )

  expect(out.diagnostics.skippedTouchedStopCount).toBeGreaterThan(0)
  const support = out.candidates.find((c) => c.setup === 'SUPPORT_RECOVERY')
  // Bar 30 must NEVER be selected because bar 45 breached its stop
  if (support !== undefined) {
    expect(support.anchorStartIndex).not.toBe(30)
    expect(support.facts.stopTouchedSinceStructure).toBe(false)
  }
})

test('skips deterministically obstructed targets before Jev dispatch', () => {
  const bars = makeStructured60Bars(100)
  // Inject two strict opposing interior high pivots at exact 101.20 strictly between entry (~100.55) and target (~102.39)
  bars[20] = makeBar(20, 100.6, 101.2, 100.4, 100.8)
  bars[38] = makeBar(38, 100.6, 101.2, 100.4, 100.8)

  const entry = bars.at(-1)!.closeMicros
  const obstructedTarget = 102_390_000n
  const check = checkDeterministicTargetObstructionMicros(bars, 'LONG', entry, obstructedTarget)
  expect(check.status).toBe('PRESENT')

  const out = Result.getOrThrow(
    extractDeterministicStructuralCandidates({
      symbol: 'AAPL',
      decisionTimeMs: bars.at(-1)!.barEndMs,
      bars,
      longReferencePriceMicros: entry,
      shortReferencePriceMicros: entry,
    }),
  )
  expect(out.diagnostics.skippedObstructedTargetCount).toBeGreaterThan(0)
  for (const cand of out.candidates) {
    expect(cand.facts.deterministicTargetObstruction).toBe('ABSENT')
    expect(
      checkDeterministicTargetObstructionMicros(
        out.causalBars,
        cand.direction,
        cand.referencePriceMicros,
        cand.targetPriceMicros,
      ).status,
    ).toBe('ABSENT')
  }
})

test('property: causality — appending future bars never alters prior candidates', () => {
  const barStepArb = fc.record({
    deltaCents: fc.integer({ min: -45, max: 45 }),
    upperWickCents: fc.integer({ min: 5, max: 50 }),
    lowerWickCents: fc.integer({ min: 5, max: 50 }),
    vol: fc.integer({ min: 500, max: 50_000 }),
  })

  fc.assert(
    fc.property(
      fc.array(barStepArb, { minLength: 25, maxLength: 55 }),
      fc.array(barStepArb, { minLength: 1, maxLength: 15 }),
      fc.constantFrom('MU', 'NVDA', 'TSLA', 'INTC', 'AAPL'),
      (pastSteps, futureSteps, symbol) => {
        let priceCents = 10_000
        const buildSeries = (steps: typeof pastSteps, startIndex: number) =>
          steps.map((step, offset) => {
            const open = priceCents
            const close = Math.max(2_000, open + step.deltaCents)
            const high = Math.max(open, close) + step.upperWickCents
            const low = Math.max(1_000, Math.min(open, close) - step.lowerWickCents)
            priceCents = close
            return makeBar(startIndex + offset, open / 100, high / 100, low / 100, close / 100, BigInt(step.vol))
          })

        const pastBars = buildSeries(pastSteps, 0)
        const futureBars = buildSeries(futureSteps, pastBars.length)
        const decisionTimeMs = pastBars.at(-1)!.barEndMs
        const refMicros = pastBars.at(-1)!.closeMicros

        const priorResult = Result.getOrThrow(
          extractDeterministicStructuralCandidates({
            symbol,
            decisionTimeMs,
            bars: pastBars,
            longReferencePriceMicros: refMicros,
            shortReferencePriceMicros: refMicros,
          }),
        )
        const withFutureResult = Result.getOrThrow(
          extractDeterministicStructuralCandidates({
            symbol,
            decisionTimeMs,
            bars: [...pastBars, ...futureBars],
            longReferencePriceMicros: refMicros,
            shortReferencePriceMicros: refMicros,
          }),
        )

        expect(withFutureResult.diagnostics.excludedFutureBarCount).toBe(futureBars.length)
        expect(withFutureResult.causalBars).toEqual(priorResult.causalBars)
        expect(withFutureResult.atr14Micros).toBe(priorResult.atr14Micros)
        expect(withFutureResult.vwapMicros).toBe(priorResult.vwapMicros)
        expect(withFutureResult.candidates).toEqual(priorResult.candidates)

        // 100% 3-bar pivot precision invariant on every emitted support/resistance candidate
        for (const cand of priorResult.candidates) {
          if (cand.setup === 'SUPPORT_RECOVERY') {
            expect(isThreeBarSwingLow(priorResult.causalBars, cand.anchorStartIndex)).toBe(true)
            expect(cand.stopPriceMicros).toBeLessThan(cand.structureLowMicros)
          } else if (cand.setup === 'RESISTANCE_REJECTION') {
            expect(isThreeBarSwingHigh(priorResult.causalBars, cand.anchorStartIndex)).toBe(true)
            expect(cand.stopPriceMicros).toBeGreaterThan(cand.structureHighMicros)
          }
          expect(cand.facts.stopBeyondStructure).toBe(true)
          expect(cand.facts.stopTouchedSinceStructure).toBe(false)
          expect(cand.facts.deterministicTargetObstruction).toBe('ABSENT')
        }
      },
    ),
    { numRuns: 100 },
  )
})

test('median thread CPU time per 60-bar symbol extraction stays strictly below 1ms', () => {
  const bars = makeStructured60Bars(120)
  const decisionTimeMs = bars.at(-1)!.barEndMs
  const refMicros = bars.at(-1)!.closeMicros

  // Warmup
  for (let i = 0; i < 20; i++) {
    Result.getOrThrow(
      extractDeterministicStructuralCandidates({
        symbol: 'MU',
        decisionTimeMs,
        bars,
        longReferencePriceMicros: refMicros,
        shortReferencePriceMicros: refMicros,
        policy: defaultStructuralCandidatePolicy,
      }),
    )
  }

  const batchSize = 10
  const samples: number[] = []
  for (let sample = 0; sample < 9; sample++) {
    const startCpu = process.threadCpuUsage()
    for (let j = 0; j < batchSize; j++) {
      const idx = sample * batchSize + j
      Result.getOrThrow(
        extractDeterministicStructuralCandidates({
          symbol: V55_CANDIDATE_SYMBOLS[idx % V55_CANDIDATE_SYMBOLS.length]!,
          decisionTimeMs,
          bars,
          longReferencePriceMicros: refMicros,
          shortReferencePriceMicros: refMicros,
        }),
      )
    }
    const cpuDelta = process.threadCpuUsage(startCpu)
    samples.push((cpuDelta.user + cpuDelta.system) / 1000 / batchSize)
  }
  samples.sort((a, b) => a - b)
  const medianMs = samples[Math.floor(samples.length / 2)]!
  expect(medianMs).toBeLessThan(1.0)
})

test('computes cumulative session VWAP from session open BEFORE slicing the trailing 60-bar chart window', () => {
  // 90 bars in one UTC trading session: bars 0..29 heavy volume at $90, bars 30..89 light volume around $100
  const sessionBars: ClosedMinuteBarMicros[] = []
  for (let i = 0; i < 90; i++) {
    if (i < 30) {
      sessionBars.push(makeBar(i, 90.0, 90.3, 89.7, 90.1, 200_000n))
    } else {
      const base = 100.0 + ((i % 4) - 1.5) * 0.1
      sessionBars.push(makeBar(i, base, base + 0.2, base - 0.2, base + 0.05, 5_000n))
    }
  }
  // Make bar 89 close at $99.50 (BELOW trailing 60-bar VWAP ~$100.00, yet ABOVE true 90-bar session VWAP ~$90.50!)
  sessionBars[89] = makeBar(89, 99.7, 99.8, 99.4, 99.5, 5_000n)
  // Add a clean unbroken support pivot at bar 65 (window index 35) and resistance target at bar 50 (window index 20)
  sessionBars[50] = makeBar(50, 100.5, 101.8, 100.4, 101.0, 5_000n)
  sessionBars[65] = makeBar(65, 99.2, 99.4, 98.4, 99.1, 5_000n)

  const decisionTimeMs = sessionBars.at(-1)!.barEndMs
  const refMicros = sessionBars.at(-1)!.closeMicros
  const out = Result.getOrThrow(
    extractDeterministicStructuralCandidates({
      symbol: 'MU',
      decisionTimeMs,
      bars: sessionBars,
      longReferencePriceMicros: refMicros,
      shortReferencePriceMicros: refMicros,
    }),
  )

  const fullSessionVwapSeries = computeCausalSessionVwapSeriesMicros(sessionBars)
  const truncatedWindowVwap = computeCausalVwapMicros(sessionBars.slice(30))

  expect(out.causalBars.length).toBe(60)
  expect(out.causalVwapSeriesMicros.length).toBe(60)
  expect(out.causalVwapSeriesMicros).toEqual(fullSessionVwapSeries.slice(30))
  expect(out.vwapMicros).toBe(fullSessionVwapSeries.at(-1)!)
  // True session VWAP (~$90.50) is dramatically lower than truncated 60-bar VWAP (~$100.00)
  expect(out.vwapMicros).toBeLessThan(truncatedWindowVwap - 5_000_000n)

  const support = out.candidates.find((c) => c.setup === 'SUPPORT_RECOVERY')
  expect(support).toBeDefined()
  // Close ($99.50) is ABOVE true session VWAP (~$90.50), whereas a 60-bar rolling VWAP would mislabel it BELOW!
  expect(support!.metrics.latestCloseVsVwap).toBe('ABOVE')

  // Appending future bars 90..99 must still preserve exact causality
  const futureBars = Array.from({ length: 10 }, (_, k) => makeBar(90 + k, 120, 125, 119, 124, 500_000n))
  const withFuture = Result.getOrThrow(
    extractDeterministicStructuralCandidates({
      symbol: 'MU',
      decisionTimeMs,
      bars: [...sessionBars, ...futureBars],
      longReferencePriceMicros: refMicros,
      shortReferencePriceMicros: refMicros,
    }),
  )
  expect(withFuture.vwapMicros).toBe(out.vwapMicros)
  expect(withFuture.causalVwapSeriesMicros).toEqual(out.causalVwapSeriesMicros)
  expect(withFuture.candidates).toEqual(out.candidates)
})
