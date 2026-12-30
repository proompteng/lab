import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { activeStrategyName, loadActiveStrategyProtocol } from '@/src/strategy'
import { checkProperty } from '@/src/testing/property-test-support'
import {
  computeCausalSessionIndicators,
  decodeIntersessionLiquidityReversalPolicy,
  defaultIntersessionLiquidityReversalPolicy,
  evaluateIntersessionExit,
  evaluateObservedSpreadBps,
  IntersessionLiquidityReversalPlanner,
  intersessionLiquidityReversalBehaviorHash,
  intersessionLiquidityReversalIdentity,
  intersessionLiquidityReversalPolicyHash,
  intersessionLiquidityReversalSchemaVersion,
  intersessionLiquidityReversalStrategyName,
  planIntersessionProtectiveBracket,
  planIntersessionReversalEntries,
  type CompletedSessionBarSummary,
  type IntersessionCandidateObservation,
} from './index'

const makeDate = (index: number): string => {
  const base = Date.UTC(2025, 0, 2 + index)
  return new Date(base).toISOString().slice(0, 10)
}

/**
 * Generates 15 prior completed sessions with uniform ~2% true range (ATR14 = 0.02)
 * and sets the final prior session's open/close to produce `lastIntradayReturn`.
 */
const makeControlledHistory = (
  lastIntradayReturn: number,
  options?: { readonly sessions?: number; readonly basePrice?: number; readonly lastGapRatio?: number },
): CompletedSessionBarSummary[] => {
  const sessions = options?.sessions ?? 15
  const base = options?.basePrice ?? 100
  const lastGapRatio = options?.lastGapRatio ?? 0
  const rows: CompletedSessionBarSummary[] = []
  let prevClose = base

  for (let i = 0; i < sessions; i++) {
    const isLast = i === sessions - 1
    const open = isLast ? prevClose * (1 + lastGapRatio) : prevClose
    const close = isLast ? open * (1 + lastIntradayReturn) : open
    const high = isLast ? Math.max(open, close) * 1.001 : open * 1.01
    const low = isLast ? Math.min(open, close) * 0.999 : open * 0.99
    rows.push({
      sessionDate: makeDate(i),
      open,
      high,
      low,
      close,
    })
    prevClose = close
  }
  return rows
}

const makeObservation = (
  symbol: string,
  referencePrice = 100,
  priorWindowDollarVolumeUsd: number | null = 50_000_000,
  observedQuote?: IntersessionCandidateObservation['observedQuote'],
): IntersessionCandidateObservation => ({
  symbol,
  referencePrice,
  priorWindowDollarVolumeUsd,
  ...(observedQuote === undefined ? {} : { observedQuote }),
})

describe('intersession-liquidity-reversal policy and identity', () => {
  test('decodes default offline-only policy and pins deterministic identity hashes', () => {
    const decoded = Result.getOrThrow(
      decodeIntersessionLiquidityReversalPolicy(defaultIntersessionLiquidityReversalPolicy),
    )
    expect(decoded.schemaVersion).toBe(intersessionLiquidityReversalSchemaVersion)
    expect(decoded.offlineOnly).toBe(true)
    expect(decoded.candidateSymbols).toHaveLength(17)
    expect(decoded.candidateSymbols).not.toContain('SPY')

    const hashA = Result.getOrThrow(intersessionLiquidityReversalPolicyHash(decoded))
    const hashB = Result.getOrThrow(intersessionLiquidityReversalPolicyHash(defaultIntersessionLiquidityReversalPolicy))
    expect(hashA).toBe(hashB)
    expect(hashA).toMatch(/^[0-9a-f]{64}$/)

    const identity = Result.getOrThrow(intersessionLiquidityReversalIdentity(decoded))
    expect(identity.strategyName).toBe(intersessionLiquidityReversalStrategyName)
    expect(identity.behaviorHash).toBe(intersessionLiquidityReversalBehaviorHash)
    expect(identity.parameterHash).toBe(hashA)
    expect(identity.protocolHash).toMatch(/^[0-9a-f]{64}$/)
  })

  test('rejects tampered offlineOnly, universe, and risk bounds', () => {
    expect(
      Result.isFailure(
        decodeIntersessionLiquidityReversalPolicy({
          ...defaultIntersessionLiquidityReversalPolicy,
          offlineOnly: false,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeIntersessionLiquidityReversalPolicy({
          ...defaultIntersessionLiquidityReversalPolicy,
          candidateSymbols: ['SPY'],
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeIntersessionLiquidityReversalPolicy({
          ...defaultIntersessionLiquidityReversalPolicy,
          maxGrossWeight: 5.0,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeIntersessionLiquidityReversalPolicy({
          ...defaultIntersessionLiquidityReversalPolicy,
          minOrderNotionalUsd: 5000,
          minPreScaleNotionalUsd: 2000,
        }),
      ),
    ).toBe(true)
  })

  test('leaves active production strategy and v60 protocol untouched', () => {
    expect(activeStrategyName).toBe('jev')
    const activeProtocol = Result.getOrThrow(loadActiveStrategyProtocol())
    expect(activeProtocol.schemaVersion).toBe('bayn.jev.protocol.v60')
  })
})

describe('intraday-only vs overnight separation and warmup', () => {
  test('pure overnight gap followed by flat intraday session produces zero dislocation and no entry', () => {
    const history = makeControlledHistory(0, { lastGapRatio: 0.04 })
    const indicators = computeCausalSessionIndicators(history, 14, 10, makeDate(15))
    expect(indicators).not.toBeNull()
    expect(indicators?.priorIntradayReturn).toBe(0)

    const plan = planIntersessionReversalEntries({
      policy: defaultIntersessionLiquidityReversalPolicy,
      sessionDate: makeDate(15),
      sessionMinutes: 390,
      equityUsd: 92_905.77,
      historyBySymbol: { AAPL: history },
      observations: [makeObservation('AAPL', 104)],
    })
    expect(plan.entries).toEqual([])
    expect(plan.rejected['AAPL']).toBe('BELOW_DISLOCATION_THRESHOLD')
  })

  test('fades large intraday surge SHORT, large selloff LONG, and rejects sub-threshold move', () => {
    // 14 prior TRs ~0.02 each; last day intraday move +3% gives z ~ -1.5 (< -1.0 -> SHORT)
    const surge = makeControlledHistory(0.03)
    const selloff = makeControlledHistory(-0.03)
    // Last day move +1.5% with 2% ATR gives |z| ~ 0.75 < 1.0
    const mild = makeControlledHistory(0.015)

    const plan = planIntersessionReversalEntries({
      policy: defaultIntersessionLiquidityReversalPolicy,
      sessionDate: makeDate(15),
      sessionMinutes: 390,
      equityUsd: 92_905.77,
      historyBySymbol: { AAPL: surge, NVDA: selloff, MSFT: mild },
      observations: [makeObservation('AAPL', 103), makeObservation('NVDA', 97), makeObservation('MSFT', 101.5)],
    })

    expect(plan.entries.map((e) => [e.symbol, e.side])).toEqual([
      ['NVDA', 'LONG'],
      ['AAPL', 'SHORT'],
    ])
    expect(plan.rejected['MSFT']).toBe('BELOW_DISLOCATION_THRESHOLD')
    expect(plan.flattenMinuteFromOpen).toBe(385)
  })

  test('fails closed with insufficient history, short sessions, non-candidates, and breaks ties deterministically', () => {
    const shortHistory = makeControlledHistory(-0.04, { sessions: 10 }) // only 9 true ranges < 10
    const exactHistory = makeControlledHistory(-0.04, { sessions: 15 })

    const plan = planIntersessionReversalEntries({
      policy: defaultIntersessionLiquidityReversalPolicy,
      sessionDate: makeDate(15),
      sessionMinutes: 210,
      equityUsd: 92_905.77,
      historyBySymbol: { AAPL: shortHistory, AMZN: exactHistory, AMD: exactHistory },
      observations: [
        makeObservation('SPY', 500),
        makeObservation('CRDO', 50),
        makeObservation('AAPL', 96),
        makeObservation('AMZN', 96),
        makeObservation('AMD', 96),
      ],
    })
    expect(plan.flattenMinuteFromOpen).toBe(205)
    expect(plan.rejected['SPY']).toBe('NON_CANDIDATE')
    expect(plan.rejected['CRDO']).toBe('NON_CANDIDATE')
    expect(plan.rejected['AAPL']).toBe('INSUFFICIENT_HISTORY')
    // Identical z-score tie broken by compareCodePoint: AMD before AMZN
    expect(plan.entries.map((e) => e.symbol)).toEqual(['AMD', 'AMZN'])

    const tooShort = planIntersessionReversalEntries({
      policy: defaultIntersessionLiquidityReversalPolicy,
      sessionDate: makeDate(15),
      sessionMinutes: 15,
      equityUsd: 92_905.77,
      historyBySymbol: { AMD: exactHistory },
      observations: [makeObservation('AMD', 96)],
    })
    expect(tooShort.entries).toEqual([])
    expect(tooShort.rejected['AMD']).toBe('SESSION_TOO_SHORT')
  })
})

describe('spread guard, volume participation cap, and bracket quantization', () => {
  test('enforces causal 15bp spread guard and rejects missing, zero, crossed, and wide quotes', () => {
    expect(evaluateObservedSpreadBps(null)).toBeNull()
    expect(evaluateObservedSpreadBps({ bidPrice: 0, askPrice: 100 })).toBeNull()
    expect(evaluateObservedSpreadBps({ bidPrice: 101, askPrice: 100 })).toBeNull()
    expect(evaluateObservedSpreadBps({ bidPrice: 100, askPrice: 100.15 })).toBeCloseTo(14.9888, 3)

    const history = makeControlledHistory(-0.04)
    const plan = planIntersessionReversalEntries({
      policy: defaultIntersessionLiquidityReversalPolicy,
      sessionDate: makeDate(15),
      sessionMinutes: 390,
      equityUsd: 92_905.77,
      historyBySymbol: {
        AAPL: history,
        AMZN: history,
        AMD: history,
        NVDA: history,
        MSFT: history,
      },
      observations: [
        makeObservation('AAPL', 100, 50_000_000, { bidPrice: 99.93, askPrice: 100.07 }), // ~14bp PASS
        makeObservation('AMZN', 100, 50_000_000, { bidPrice: 99.9, askPrice: 100.1 }), // ~20bp REJECT
        makeObservation('AMD', 100, 50_000_000, { bidPrice: 100.05, askPrice: 100.0 }), // crossed REJECT
        makeObservation('NVDA', 100, 50_000_000, { bidPrice: 100, askPrice: 100.2, spreadBps: 15.01 }), // >15bp REJECT
        makeObservation('MSFT', 100, 50_000_000, null), // missing REJECT
      ],
      enforceObservedSpreadGuard: true,
    })

    expect(plan.entries.map((e) => e.symbol)).toEqual(['AAPL'])
    expect(plan.rejected['AMZN']).toBe('SPREAD_GUARD_REJECTED')
    expect(plan.rejected['AMD']).toBe('SPREAD_GUARD_REJECTED')
    expect(plan.rejected['NVDA']).toBe('SPREAD_GUARD_REJECTED')
    expect(plan.rejected['MSFT']).toBe('SPREAD_GUARD_REJECTED')
  })

  test('caps leg notional at 2% of prior-window dollar volume', () => {
    const history = makeControlledHistory(-0.04)
    const plan = planIntersessionReversalEntries({
      policy: defaultIntersessionLiquidityReversalPolicy,
      sessionDate: makeDate(15),
      sessionMinutes: 390,
      equityUsd: 92_905.77,
      historyBySymbol: { AAPL: history, NVDA: history },
      observations: [
        makeObservation('AAPL', 100, 250_000), // 2% = $5,000 cap
        makeObservation('NVDA', 100, 50_000), // 2% = $1,000 < $2,000 minPreScaleNotional
      ],
    })
    expect(plan.entries).toHaveLength(1)
    expect(plan.entries[0]?.symbol).toBe('AAPL')
    expect(plan.entries[0]?.notionalUsd).toBeLessThanOrEqual(5_000)
    expect(plan.rejected['NVDA']).toBe('BELOW_MIN_NOTIONAL')
  })

  test('orders and quantizes LONG and SHORT protective brackets strictly on Alpaca ticks', () => {
    const longBracket = planIntersessionProtectiveBracket({
      symbol: 'AAPL',
      side: 'LONG',
      referencePriceMicros: 123_456_789n,
      stopBps: 250,
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: 10,
    })
    expect(longBracket).not.toBeNull()
    if (longBracket !== null) {
      expect(longBracket.stopLimitPriceMicros).toBeGreaterThan(0n)
      expect(longBracket.stopLimitPriceMicros).toBeLessThanOrEqual(longBracket.stopPriceMicros)
      expect(longBracket.stopPriceMicros).toBeLessThan(longBracket.entryLimitPriceMicros)
      expect(longBracket.entryLimitPriceMicros % 10_000n).toBe(0n)
      expect(longBracket.stopPriceMicros % 10_000n).toBe(0n)
      expect(longBracket.stopLimitPriceMicros % 10_000n).toBe(0n)
    }

    const shortBracket = planIntersessionProtectiveBracket({
      symbol: 'AAPL',
      side: 'SHORT',
      referencePriceMicros: 123_456_789n,
      stopBps: 250,
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: 10,
    })
    expect(shortBracket).not.toBeNull()
    if (shortBracket !== null) {
      expect(shortBracket.entryLimitPriceMicros).toBeLessThan(shortBracket.stopPriceMicros)
      expect(shortBracket.stopPriceMicros).toBeLessThanOrEqual(shortBracket.stopLimitPriceMicros)
      expect(shortBracket.entryLimitPriceMicros % 10_000n).toBe(0n)
      expect(shortBracket.stopPriceMicros % 10_000n).toBe(0n)
      expect(shortBracket.stopLimitPriceMicros % 10_000n).toBe(0n)
    }
  })
})

describe('exit mechanics and planner state persistence', () => {
  test('fills LONG and SHORT gap-through stops conservatively and unstopped legs at hard flat', () => {
    const barsLongGap = [
      { open: 100, high: 101, low: 99, close: 100 },
      { open: 100, high: 100.5, low: 99.5, close: 100 },
      { open: 94, high: 96, low: 93, close: 95 }, // gaps below 97 stop -> fills at 94
      { open: 98, high: 99, low: 97, close: 98 },
    ]
    expect(
      evaluateIntersessionExit({
        side: 'LONG',
        stopPrice: 97,
        entryMinute: 1,
        flattenMinute: 3,
        bars: barsLongGap,
      }),
    ).toEqual({ exitMinute: 2, exitPrice: 94, reason: 'STOP' })

    const barsShortGap = [
      { open: 100, high: 101, low: 99, close: 100 },
      { open: 100, high: 100.5, low: 99.5, close: 100 },
      { open: 106, high: 107, low: 104, close: 105 }, // gaps above 103 stop -> fills at 106
      { open: 102, high: 103, low: 101, close: 102 },
    ]
    expect(
      evaluateIntersessionExit({
        side: 'SHORT',
        stopPrice: 103,
        entryMinute: 1,
        flattenMinute: 3,
        bars: barsShortGap,
      }),
    ).toEqual({ exitMinute: 2, exitPrice: 106, reason: 'STOP' })

    const barsFlat = [
      { open: 100, high: 101, low: 99, close: 100 },
      { open: 100, high: 102, low: 98, close: 101 },
      { open: 101, high: 103, low: 99, close: 102 },
      { open: 102.5, high: 103, low: 102, close: 102.5 },
    ]
    expect(
      evaluateIntersessionExit({
        side: 'LONG',
        stopPrice: 95,
        entryMinute: 1,
        flattenMinute: 3,
        bars: barsFlat,
      }),
    ).toEqual({ exitMinute: 3, exitPrice: 102.5, reason: 'HARD_FLAT' })
  })

  test('planner export/import round-trip produces identical multi-session decisions', () => {
    const plannerA = new IntersessionLiquidityReversalPlanner(defaultIntersessionLiquidityReversalPolicy)
    const history = makeControlledHistory(-0.04)
    for (const row of history) {
      plannerA.onSessionEnd({ AAPL: row, NVDA: row, SPY: row })
    }
    const snapshot = plannerA.exportHistory()
    expect(Object.keys(snapshot)).toEqual(['AAPL', 'NVDA'])

    const plannerB = new IntersessionLiquidityReversalPlanner(defaultIntersessionLiquidityReversalPolicy)
    plannerB.importHistory(snapshot)

    const input = {
      sessionDate: makeDate(15),
      sessionMinutes: 390,
      equityUsd: 92_905.77,
      observations: [makeObservation('AAPL', 100), makeObservation('NVDA', 100)],
    }
    const planA = plannerA.planEntries(input)
    const planB = plannerB.planEntries(input)
    expect(planB).toEqual(planA)
    expect(planA.entries).toHaveLength(2)

    // Each session closes once. A missing name cannot inherit an older signal.
    const final = { ...history.at(-1)!, sessionDate: input.sessionDate }
    plannerB.onSessionEnd({ NVDA: final })
    const decision = plannerB.planEntries({ ...input, sessionDate: makeDate(16) })
    expect(decision.entries.map((e) => e.symbol)).toEqual(['NVDA'])
    expect(decision.rejected['AAPL']).toBe('INSUFFICIENT_HISTORY')
    expect(() => plannerB.onSessionEnd({ NVDA: final })).toThrow()
    expect(() => plannerB.onSessionEnd({ AAPL: final, NVDA: { ...final, sessionDate: makeDate(16) } })).toThrow()
    expect(plannerB.planEntries({ ...input, sessionDate: makeDate(16) })).toEqual(decision)
    plannerB.onSessionEnd({})
    expect(plannerB.exportHistory()).toEqual({})
  })
})

describe('property-based causality and V7 risk envelope invariants', () => {
  test('property: future session mutations cannot alter current plan entries', () => {
    const baseHistory = makeControlledHistory(-0.035)
    const decisionDate = makeDate(15)
    const baseline = planIntersessionReversalEntries({
      policy: defaultIntersessionLiquidityReversalPolicy,
      sessionDate: decisionDate,
      sessionMinutes: 390,
      equityUsd: 92_905.77,
      historyBySymbol: { AAPL: baseHistory },
      observations: [makeObservation('AAPL', 100)],
    })
    expect(baseline.entries).toHaveLength(1)
    const baselineSerialized = JSON.stringify(baseline, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))

    checkProperty(
      'islr-future-session-causality',
      fc.property(
        fc.integer({ min: 0, max: 30 }),
        fc.double({ min: 1, max: 1000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.5, max: 1.5, noNaN: true, noDefaultInfinity: true }),
        (offset, open, ratio) => {
          const futureRow: CompletedSessionBarSummary = {
            sessionDate: makeDate(15 + offset),
            open,
            high: open * Math.max(1.01, ratio),
            low: open * Math.min(0.99, ratio),
            close: open * ratio,
          }
          const mutated = planIntersessionReversalEntries({
            policy: defaultIntersessionLiquidityReversalPolicy,
            sessionDate: decisionDate,
            sessionMinutes: 390,
            equityUsd: 92_905.77,
            historyBySymbol: { AAPL: [...baseHistory, futureRow] },
            observations: [makeObservation('AAPL', 100)],
          })
          const mutatedSerialized = JSON.stringify(mutated, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
          expect(mutatedSerialized).toBe(baselineSerialized)
        },
      ),
      50,
    )
  })

  test('property: arbitrary multi-symbol dislocations always satisfy V7 risk envelope and bracket invariants', () => {
    const symbols = defaultIntersessionLiquidityReversalPolicy.candidateSymbols

    const symArb = fc.record({
      active: fc.boolean(),
      intradayRet: fc.double({ min: -0.15, max: 0.15, noNaN: true, noDefaultInfinity: true }),
      atrRatio: fc.double({ min: 0.005, max: 0.08, noNaN: true, noDefaultInfinity: true }),
      price: fc.double({ min: 10, max: 1000, noNaN: true, noDefaultInfinity: true }),
    })

    checkProperty(
      'islr-v7-risk-envelope',
      fc.property(
        fc.double({ min: 25_000, max: 500_000, noNaN: true, noDefaultInfinity: true }),
        fc.array(symArb, { minLength: symbols.length, maxLength: symbols.length }),
        (equityUsd, configs) => {
          const historyBySymbol: Record<string, CompletedSessionBarSummary[]> = {}
          const observations: IntersessionCandidateObservation[] = []

          for (let i = 0; i < symbols.length; i++) {
            const sym = symbols[i]!
            const cfg = configs[i]!
            if (!cfg.active) continue
            const rows: CompletedSessionBarSummary[] = []
            const halfRange = cfg.atrRatio / 2
            let prevClose = cfg.price
            for (let d = 0; d < 15; d++) {
              const isLast = d === 14
              const open = prevClose
              const close = isLast ? open * (1 + cfg.intradayRet) : open
              rows.push({
                sessionDate: makeDate(d),
                open,
                high: Math.max(open, close) * (1 + halfRange),
                low: Math.min(open, close) * Math.max(0.01, 1 - halfRange),
                close,
              })
              prevClose = close
            }
            historyBySymbol[sym] = rows
            observations.push(makeObservation(sym, cfg.price, 50_000_000))
          }

          const plan = planIntersessionReversalEntries({
            policy: defaultIntersessionLiquidityReversalPolicy,
            sessionDate: makeDate(15),
            sessionMinutes: 390,
            equityUsd,
            historyBySymbol,
            observations,
          })

          expect(plan.grossWeight).toBeLessThanOrEqual(2.5 + 1e-9)
          expect(Math.abs(plan.netWeight)).toBeLessThanOrEqual(1.667 + 1e-9)
          expect(plan.buyingPowerWeight).toBeLessThanOrEqual(4.0 + 1e-9)
          expect(plan.aggregateOpenRiskBps).toBeLessThanOrEqual(375 + 1e-6)

          for (const entry of plan.entries) {
            expect(Number.isSafeInteger(entry.shares)).toBe(true)
            expect(entry.shares).toBeGreaterThan(0)
            const loss =
              (Math.abs(Number(entry.bracketMicros.entryLimitPriceMicros - entry.bracketMicros.stopLimitPriceMicros)) *
                entry.shares) /
              1_000_000
            expect(loss).toBeLessThanOrEqual((equityUsd * 75) / 10_000 + 1e-8)
            expect(entry.targetWeight).toBeLessThanOrEqual(0.5 + 1e-9)
            expect(entry.notionalUsd).toBeGreaterThanOrEqual(1500)
            expect(entry.notionalMicros % 10_000n).toBe(0n)
            expect(entry.bracketMicros.entryLimitPriceMicros % 10_000n).toBe(0n)
            expect(entry.bracketMicros.stopPriceMicros % 10_000n).toBe(0n)
            expect(entry.bracketMicros.stopLimitPriceMicros % 10_000n).toBe(0n)
            if (entry.side === 'LONG') {
              expect(entry.bracketMicros.stopLimitPriceMicros).toBeLessThanOrEqual(entry.bracketMicros.stopPriceMicros)
              expect(entry.bracketMicros.stopPriceMicros).toBeLessThan(entry.bracketMicros.entryLimitPriceMicros)
            } else {
              expect(entry.bracketMicros.entryLimitPriceMicros).toBeLessThan(entry.bracketMicros.stopPriceMicros)
              expect(entry.bracketMicros.stopPriceMicros).toBeLessThanOrEqual(entry.bracketMicros.stopLimitPriceMicros)
            }
          }
        },
      ),
      80,
    )
  })
})

describe('reversal evidence and funded price risk', () => {
  const plan = (volume: number | null, move = -0.04) =>
    planIntersessionReversalEntries({
      policy: defaultIntersessionLiquidityReversalPolicy,
      sessionDate: makeDate(15),
      sessionMinutes: 390,
      equityUsd: 92_905.77,
      historyBySymbol: { AAPL: makeControlledHistory(move) },
      observations: [makeObservation('AAPL', 99.97, volume)],
    })

  test('missing volume and a tight median cannot override current liquidity evidence', () => {
    for (const volume of [null, 0, -1, Number.NaN]) {
      expect(plan(volume).entries).toHaveLength(0)
      expect(plan(volume).rejected['AAPL']).toBe('MISSING_VOLUME')
    }
    expect(evaluateObservedSpreadBps({ bidPrice: 99, askPrice: 101, spreadBps: 1 })).toBeCloseTo(200, 6)
  })

  test('sizes whole shares for the full quantized entry to stop-limit distance on both sides', () => {
    for (const change of [-0.04, 0.04]) {
      const result = plan(50_000_000, change)
      expect(result.entries).toHaveLength(1)
      const leg = result.entries[0]!
      const { entryLimitPriceMicros, stopLimitPriceMicros, stopPriceMicros } = leg.bracketMicros
      const loss = (Math.abs(Number(entryLimitPriceMicros - stopLimitPriceMicros)) * leg.shares) / 1_000_000
      expect(Number.isSafeInteger(leg.shares)).toBe(true)
      expect(leg.shares).toBeGreaterThan(0)
      expect(loss).toBeLessThanOrEqual((92_905.77 * 75) / 10_000)
      expect(result.aggregateOpenRiskBps).toBeCloseTo((loss * 10_000) / 92_905.77, 8)
      expect(leg.stopPrice).toBe(Number(stopPriceMicros) / 1_000_000)
    }
  })

  test('a missing monitoring bar or scheduled exit cannot manufacture a flat price', () => {
    const bar = { open: 100, high: 101, low: 99, close: 100 }
    for (const bars of [
      [bar, bar],
      [bar, undefined, bar],
      [bar, bar, { ...bar, open: 0 }],
    ]) {
      const exit = evaluateIntersessionExit({ side: 'LONG', stopPrice: 96, entryMinute: 0, flattenMinute: 2, bars })
      expect(exit).toMatchObject({ reason: 'UNPRICED', exitPrice: null })
    }
  })
})
