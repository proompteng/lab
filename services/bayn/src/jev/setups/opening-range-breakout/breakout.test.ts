import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { MarketCalendarObservationSchema } from '../../../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../../../broker/alpaca/normalizers'
import { regularEquitySessions } from '../../../market-hours'
import { IsoDateSchema } from '../../../schemas'
import { utcInstantFromEpochMillis } from '../../../time'
import {
  evaluateFrozenRangeReentryCheckpoint,
  evaluateOpeningRangeBreakout,
  requiredOpeningRangeBuyingPowerMicros,
  type OpeningRangeBar,
  type OpeningRangeBreakoutParameters,
  type OpeningRangeEvaluationInput,
  type OpeningRangeQuote,
} from './breakout'
import {
  defaultOpeningRangeBreakoutParameters,
  openingRangeBreakoutRegistration,
  openingRangeBreakoutSetup,
} from './registration'

const SESSION_DATE = Schema.decodeUnknownSync(IsoDateSchema)('2026-10-15')

const regularCalendar = Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
  Result.getOrThrow(
    normalizeMarketCalendarResult(
      [{ session_open: '0400', session_close: '2000', date: SESSION_DATE, open: '09:30', close: '16:00' }],
      { start: SESSION_DATE, end: SESSION_DATE },
    ),
  ),
)
const regularSession = regularEquitySessions(regularCalendar)[0]!

const minuteIso = (offsetMinutes: number, extraMs = 0): string =>
  utcInstantFromEpochMillis(Date.parse(regularSession.openAt) + offsetMinutes * 60_000 + extraMs)

const buildBars = (symbol: string, postRangeCloses: readonly number[]): readonly OpeningRangeBar[] => {
  const bars: OpeningRangeBar[] = []
  for (let m = 0; m < 15; m += 1) {
    const ingestedAt = minuteIso(m + 1, 200)
    bars.push({
      symbol,
      eventAt: minuteIso(m),
      ingestedAt,
      availableAt: ingestedAt,
      channel: 'bars',
      final: true,
      open: 100.5,
      high: m === 4 ? 101.0 : 100.75,
      low: m === 9 ? 100.0 : 100.25,
      close: m === 14 ? 100.6 : 100.5,
      volume: 10_000,
      sourceOffset: String(100 + m),
    })
  }
  for (let i = 0; i < postRangeCloses.length; i += 1) {
    const m = 15 + i
    const close = postRangeCloses[i]!
    const ingestedAt = minuteIso(m + 1, 200)
    bars.push({
      symbol,
      eventAt: minuteIso(m),
      ingestedAt,
      availableAt: ingestedAt,
      channel: 'bars',
      final: true,
      open: close - 0.05,
      high: close + 0.1,
      low: close - 0.1,
      close,
      volume: 15_000,
      sourceOffset: String(200 + i),
    })
  }
  return bars
}

const freshQuote = (symbol: string, observedAt: string, bidPrice: number, askPrice: number): OpeningRangeQuote => {
  const eventAt = utcInstantFromEpochMillis(Date.parse(observedAt) - 500)
  return { symbol, eventAt, ingestedAt: eventAt, bidPrice, askPrice, bidSize: 500, askSize: 500 }
}

const makeParams = (
  candidateSymbols: readonly string[],
  overrides?: Partial<OpeningRangeBreakoutParameters>,
): OpeningRangeBreakoutParameters => ({
  ...defaultOpeningRangeBreakoutParameters,
  candidateSymbols,
  ...overrides,
})

const makeInput = (
  overrides: Partial<OpeningRangeEvaluationInput> &
    Pick<OpeningRangeEvaluationInput, 'observedAt' | 'bars' | 'latestQuotes'>,
): OpeningRangeEvaluationInput => ({
  sessionDate: SESSION_DATE,
  calendar: regularCalendar,
  reentry: { sessionClosedRoundTrips: [], sessionIncompleteSymbols: [] },
  funding: {
    availableBuyingPowerMicros: '50000000000',
    minimumOrderNotionalMicros: '1000000000',
    targetOrderNotionalUsd: 10_000,
    maxConcurrentPositions: 4,
    occupiedSymbols: [],
    shortEligibleSymbols: ['AAPL', 'AMZN', 'MSFT', 'NVDA'],
  },
  ...overrides,
})

describe('ORB breakout onset, portfolio capacity / Reg-T short margin, and boundary retest invariants', () => {
  test('emits LONG and SHORT proposals strictly on breakout onset (streak === 2), never repeating on streak >= 3', () => {
    const longBars = buildBars('AAPL', [101.2, 101.4, 101.6, 101.8, 100.8, 101.2, 101.5])
    const evalAt = (bars: readonly OpeningRangeBar[], symbol: string, minuteCompleted: number, close: number) => {
      const observedAt = minuteIso(minuteCompleted, 1_000)
      return evaluateOpeningRangeBreakout(
        openingRangeBreakoutSetup.ref,
        makeParams([symbol]),
        makeInput({
          observedAt,
          bars,
          latestQuotes: { [symbol]: freshQuote(symbol, observedAt, close - 0.01, close + 0.01) },
        }),
      )
    }

    // Minute 17 (bars 15..16): streak === 2 -> onset proposal emitted.
    const onset = evalAt(longBars, 'AAPL', 17, 101.4)
    expect(onset.kind).toBe('PROPOSAL')
    if (onset.kind === 'PROPOSAL') {
      expect(onset.proposals).toHaveLength(1)
      expect(onset.proposals[0]?.facts.consecutiveBreakoutBars).toBe(2)
    }

    // Minute 18 (streak === 3) and minute 19 (streak === 4): continuation bars must NOT emit proposals.
    const streak3 = evalAt(longBars, 'AAPL', 18, 101.6)
    expect(streak3.kind).toBe('ABSTENTION')
    if (streak3.kind === 'ABSTENTION') {
      expect(streak3.exclusions[0]?.reason).toBe('BREAKOUT_ALREADY_CONFIRMED')
    }

    const streak4 = evalAt(longBars, 'AAPL', 19, 101.8)
    expect(streak4.kind).toBe('ABSTENTION')
    if (streak4.kind === 'ABSTENTION') {
      expect(streak4.exclusions[0]?.reason).toBe('BREAKOUT_ALREADY_CONFIRMED')
    }

    // Minute 20 returns inside range (reset), minute 21 is streak === 1, minute 22 is fresh onset streak === 2.
    expect(evalAt(longBars, 'AAPL', 20, 100.8).kind).toBe('ABSTENTION')
    expect(evalAt(longBars, 'AAPL', 21, 101.2).kind).toBe('ABSTENTION')
    const reOnset = evalAt(longBars, 'AAPL', 22, 101.5)
    expect(reOnset.kind).toBe('PROPOSAL')
    if (reOnset.kind === 'PROPOSAL') {
      expect(reOnset.proposals[0]?.facts.consecutiveBreakoutBars).toBe(2)
    }

    // Symmetric check for SHORT breakout onset vs continuation bar.
    const shortBars = buildBars('NVDA', [99.8, 99.6, 99.4])
    const shortOnset = evalAt(shortBars, 'NVDA', 17, 99.6)
    expect(shortOnset.kind).toBe('PROPOSAL')
    if (shortOnset.kind === 'PROPOSAL') {
      expect(shortOnset.proposals[0]?.direction).toBe('SHORT')
      expect(shortOnset.proposals[0]?.facts.consecutiveBreakoutBars).toBe(2)
    }
    const shortStreak3 = evalAt(shortBars, 'NVDA', 18, 99.4)
    expect(shortStreak3.kind).toBe('ABSTENTION')
    if (shortStreak3.kind === 'ABSTENTION') {
      expect(shortStreak3.exclusions[0]?.reason).toBe('BREAKOUT_ALREADY_CONFIRMED')
    }

    // Immediate reversal LONG onset -> SHORT onset -> SHORT continuation abstention.
    const reversalBars = buildBars('MSFT', [101.2, 101.4, 99.8, 99.6, 99.4])
    expect(evalAt(reversalBars, 'MSFT', 17, 101.4).kind).toBe('PROPOSAL')
    expect(evalAt(reversalBars, 'MSFT', 18, 99.8).kind).toBe('ABSTENTION')
    const reversedShort = evalAt(reversalBars, 'MSFT', 19, 99.6)
    expect(reversedShort.kind).toBe('PROPOSAL')
    if (reversedShort.kind === 'PROPOSAL') {
      expect(reversedShort.proposals[0]?.direction).toBe('SHORT')
    }
    const reversedContinuation = evalAt(reversalBars, 'MSFT', 20, 99.4)
    expect(reversedContinuation.kind).toBe('ABSTENTION')
    if (reversedContinuation.kind === 'ABSTENTION') {
      expect(reversedContinuation.exclusions[0]?.reason).toBe('BREAKOUT_ALREADY_CONFIRMED')
    }
  })

  test('does not leak position slots or buying power when an earlier symbol is excluded for wide spread', () => {
    const observedAt = minuteIso(17, 1_000)
    const result = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      makeParams(['AAPL', 'MSFT']),
      makeInput({
        observedAt,
        bars: [...buildBars('AAPL', [101.2, 101.4]), ...buildBars('MSFT', [101.2, 101.4])],
        latestQuotes: {
          AAPL: freshQuote('AAPL', observedAt, 100.0, 102.0), // wide spread -> excluded
          MSFT: freshQuote('MSFT', observedAt, 101.39, 101.41),
        },
        funding: {
          availableBuyingPowerMicros: '10000000000',
          minimumOrderNotionalMicros: '1000000000',
          targetOrderNotionalUsd: 10_000,
          maxConcurrentPositions: 1,
          occupiedSymbols: [],
          shortEligibleSymbols: ['AAPL', 'MSFT'],
        },
      }),
    )
    expect(result.kind).toBe('PROPOSAL')
    if (result.kind !== 'PROPOSAL') return
    expect(result.proposals.map((p) => p.symbol)).toEqual(['MSFT'])
    expect(result.exclusions).toEqual([expect.objectContaining({ symbol: 'AAPL', reason: 'WIDE_SPREAD' })])
  })

  test('decrements remaining open-position slots across multi-symbol proposals in one evaluation', () => {
    const observedAt = minuteIso(17, 1_000)
    const bars = [
      ...buildBars('AAPL', [101.2, 101.4]),
      ...buildBars('AMZN', [101.2, 101.4]),
      ...buildBars('MSFT', [101.2, 101.4]),
    ]
    const result = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      makeParams(['MSFT', 'AAPL', 'AMZN']),
      makeInput({
        observedAt,
        bars,
        latestQuotes: {
          AAPL: freshQuote('AAPL', observedAt, 101.39, 101.41),
          AMZN: freshQuote('AMZN', observedAt, 101.39, 101.41),
          MSFT: freshQuote('MSFT', observedAt, 101.39, 101.41),
        },
        funding: {
          availableBuyingPowerMicros: '100000000000',
          minimumOrderNotionalMicros: '1000000000',
          targetOrderNotionalUsd: 10_000,
          maxConcurrentPositions: 3,
          occupiedSymbols: ['NVDA'],
          shortEligibleSymbols: ['AAPL', 'AMZN', 'MSFT', 'NVDA'],
        },
      }),
    )

    // 1 occupied + maxConcurrentPositions=3 => strictly 2 slots remaining (AAPL, AMZN admitted; MSFT excluded).
    expect(result.kind).toBe('PROPOSAL')
    if (result.kind !== 'PROPOSAL') return
    expect(result.proposals.map((p) => p.symbol)).toEqual(['AAPL', 'AMZN'])
    expect(result.exclusions).toEqual([expect.objectContaining({ symbol: 'MSFT', reason: 'MAX_POSITIONS_REACHED' })])
  })

  test('enforces 150% Reg-T initial margin for SHORT proposals and decrements remaining buying power across symbols', () => {
    expect(requiredOpeningRangeBuyingPowerMicros('LONG', 10_000_000_000n)).toBe(10_000_000_000n)
    expect(requiredOpeningRangeBuyingPowerMicros('SHORT', 10_000_000_000n)).toBe(15_000_000_000n)
    expect(requiredOpeningRangeBuyingPowerMicros('SHORT', 1n)).toBe(2n)

    const observedAt = minuteIso(17, 1_000)

    // Single SHORT proposal with $14,999.999999 BP (< $15,000 required for $10,000 notional at 150% Reg-T) must fail.
    const shortUnderfunded = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      makeParams(['AAPL']),
      makeInput({
        observedAt,
        bars: buildBars('AAPL', [99.8, 99.6]),
        latestQuotes: { AAPL: freshQuote('AAPL', observedAt, 99.59, 99.61) },
        funding: {
          availableBuyingPowerMicros: '14999999999',
          minimumOrderNotionalMicros: '1000000000',
          targetOrderNotionalUsd: 10_000,
          maxConcurrentPositions: 4,
          occupiedSymbols: [],
          shortEligibleSymbols: ['AAPL'],
        },
      }),
    )
    expect(shortUnderfunded.kind).toBe('ABSTENTION')
    if (shortUnderfunded.kind === 'ABSTENTION') {
      expect(shortUnderfunded.exclusions[0]?.reason).toBe('INSUFFICIENT_FUNDING')
    }

    // Multi-symbol with $25,000 BP, $10,000 target notional:
    // AAPL (SHORT, requires $15k) -> admitted, $10k BP remaining
    // AMZN (SHORT, requires $15k) -> INSUFFICIENT_FUNDING (only $10k remaining; does NOT consume BP or slot)
    // MSFT (LONG,  requires $10k) -> admitted, $0 BP remaining
    // NVDA (LONG,  requires $10k) -> INSUFFICIENT_FUNDING ($0 remaining)
    const multi = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      makeParams(['NVDA', 'MSFT', 'AMZN', 'AAPL']),
      makeInput({
        observedAt,
        bars: [
          ...buildBars('AAPL', [99.8, 99.6]),
          ...buildBars('AMZN', [99.8, 99.6]),
          ...buildBars('MSFT', [101.2, 101.4]),
          ...buildBars('NVDA', [101.2, 101.4]),
        ],
        latestQuotes: {
          AAPL: freshQuote('AAPL', observedAt, 99.59, 99.61),
          AMZN: freshQuote('AMZN', observedAt, 99.59, 99.61),
          MSFT: freshQuote('MSFT', observedAt, 101.39, 101.41),
          NVDA: freshQuote('NVDA', observedAt, 101.39, 101.41),
        },
        funding: {
          availableBuyingPowerMicros: '25000000000',
          minimumOrderNotionalMicros: '1000000000',
          targetOrderNotionalUsd: 10_000,
          maxConcurrentPositions: 4,
          occupiedSymbols: [],
          shortEligibleSymbols: ['AAPL', 'AMZN', 'MSFT', 'NVDA'],
        },
      }),
    )

    expect(multi.kind).toBe('PROPOSAL')
    if (multi.kind !== 'PROPOSAL') return
    expect(multi.proposals.map((p) => `${p.symbol}:${p.direction}`)).toEqual(['AAPL:SHORT', 'MSFT:LONG'])
    expect(multi.exclusions).toEqual([
      expect.objectContaining({ symbol: 'AMZN', reason: 'INSUFFICIENT_FUNDING' }),
      expect.objectContaining({ symbol: 'NVDA', reason: 'INSUFFICIENT_FUNDING' }),
    ])
  })

  test('holds exact boundary retests outside range (LONG close === high, SHORT close === low) and triggers checkpoint only on strict interior breach', () => {
    const readyAt = minuteIso(17, 1_000)
    const checkpointAt = minuteIso(20, 1_000)

    const longEval = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      makeParams(['AAPL']),
      makeInput({
        observedAt: readyAt,
        bars: buildBars('AAPL', [101.2, 101.4]),
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(longEval.kind).toBe('PROPOSAL')
    if (longEval.kind !== 'PROPOSAL') return
    const longRange = longEval.proposals[0]!.facts.frozenRange
    expect(longRange.high).toBe(101.0)
    expect(longRange.low).toBe(100.0)

    // LONG exact boundary retest (close === frozenRange.high === 101.0) -> HOLD_OUTSIDE_RANGE
    const longExactBoundary = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: longRange,
      direction: 'LONG',
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      maximumHoldExitAt: longEval.proposals[0]!.facts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: checkpointAt,
      calendar: regularCalendar,
      bars: buildBars('AAPL', [101.2, 101.4, 101.3, 101.1, 101.0]),
      quote: freshQuote('AAPL', checkpointAt, 100.99, 101.01),
    })
    expect(longExactBoundary).toEqual({ kind: 'HOLD_OUTSIDE_RANGE' })

    // LONG strict interior breach (close === 100.99 < 101.0) -> CHECKPOINT with SHALLOW_EDGE
    const longStrictInside = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: longRange,
      direction: 'LONG',
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      maximumHoldExitAt: longEval.proposals[0]!.facts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: checkpointAt,
      calendar: regularCalendar,
      bars: buildBars('AAPL', [101.2, 101.4, 101.3, 101.1, 100.99]),
      quote: freshQuote('AAPL', checkpointAt, 100.98, 101.0),
    })
    expect(longStrictInside.kind).toBe('CHECKPOINT')
    if (longStrictInside.kind === 'CHECKPOINT') {
      expect(longStrictInside.facts.rangePosture).toBe('RETURNED_INSIDE_RANGE')
      expect(longStrictInside.facts.depthInsideRangeBucket).toBe('SHALLOW_EDGE')
    }

    const shortEval = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      makeParams(['NVDA']),
      makeInput({
        observedAt: readyAt,
        bars: buildBars('NVDA', [99.8, 99.6]),
        latestQuotes: { NVDA: freshQuote('NVDA', readyAt, 99.59, 99.61) },
      }),
    )
    expect(shortEval.kind).toBe('PROPOSAL')
    if (shortEval.kind !== 'PROPOSAL') return
    const shortRange = shortEval.proposals[0]!.facts.frozenRange
    expect(shortRange.low).toBe(100.0)

    // SHORT exact boundary retest (close === frozenRange.low === 100.0) -> HOLD_OUTSIDE_RANGE
    const shortExactBoundary = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: shortRange,
      direction: 'SHORT',
      openedAt: readyAt,
      fillPriceMicros: '99590000',
      maximumHoldExitAt: shortEval.proposals[0]!.facts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: checkpointAt,
      calendar: regularCalendar,
      bars: buildBars('NVDA', [99.8, 99.6, 99.7, 99.9, 100.0]),
      quote: freshQuote('NVDA', checkpointAt, 99.99, 100.01),
    })
    expect(shortExactBoundary).toEqual({ kind: 'HOLD_OUTSIDE_RANGE' })

    // SHORT strict interior breach (close === 100.01 > 100.0) -> CHECKPOINT with SHALLOW_EDGE
    const shortStrictInside = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: shortRange,
      direction: 'SHORT',
      openedAt: readyAt,
      fillPriceMicros: '99590000',
      maximumHoldExitAt: shortEval.proposals[0]!.facts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: checkpointAt,
      calendar: regularCalendar,
      bars: buildBars('NVDA', [99.8, 99.6, 99.7, 99.9, 100.01]),
      quote: freshQuote('NVDA', checkpointAt, 100.0, 100.02),
    })
    expect(shortStrictInside.kind).toBe('CHECKPOINT')
    if (shortStrictInside.kind === 'CHECKPOINT') {
      expect(shortStrictInside.facts.rangePosture).toBe('RETURNED_INSIDE_RANGE')
      expect(shortStrictInside.facts.depthInsideRangeBucket).toBe('SHALLOW_EDGE')
    }
  })

  test('remains strictly RESEARCH_ONLY with zero imports from serving-policy.ts or setup-binding.ts', () => {
    expect(openingRangeBreakoutRegistration.servingStatus).toBe('RESEARCH_ONLY')
    expect(openingRangeBreakoutRegistration.grantsLiveCapitalAuthority).toBe(false)
    const breakoutSource = readFileSync(join(resolve(import.meta.dir), 'breakout.ts'), 'utf8')
    expect(breakoutSource).not.toMatch(/serving-policy/)
    expect(breakoutSource).not.toMatch(/setup-binding/)
  })
})
