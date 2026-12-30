import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { freezeEvidence } from '../immutable-evidence'
import { prepareJevRequest } from './contract'
import { prepareEntryInferenceInput } from './entry-inference-input'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60Identity,
} from './protocol'
import {
  candidateJevProtocolV60TapeV2Document,
  candidateJevProtocolV60TapeV2Identity,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  v60TapeV2EquityPolicyHash,
} from './protocol'
import { JevBatchPlanVersion, JevCandidatePlanStatus, prepareJevBatchPlan } from './batch'
import { prepareJevEvaluationRequest } from './evidence'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  V59_CHOICE_COMPANION_NOULS,
  V59_XENON_JEV_MODEL,
  V59_XENON_ORDER_TAGS,
  V59_XENON_QUESTION_NAMES,
  XENON_V60_EVIDENCE_MODES,
  XENON_V60_TAPE_V2_QUESTION_SET_SCHEMA_VERSION,
  buildV59XenonJevRequest,
  buildV60TapeV2XenonQuestions,
  decodeV59JevResponse,
  evaluateV59XenonJevFilter,
  lintV59XenonJevRequest,
  reverseV59ChoiceOptions,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicyHash,
  v60TapeV2XenonJevPolicyHash,
  v60TapeV2XenonQuestionSetFingerprint,
  v60XenonJevPolicyHash,
  type V59XenonQuestion,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonOrderTag,
} from './v59-xenon-jev-questions'
import { buildV59XenonJevRequestCompact } from './v59-xenon-prompt'
import { prepareJevTradingSignalBatch, xenonV59RequestFromObservation } from './trading-signals'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'
import {
  TAPE_CONTEXT_MAX_BYTES,
  TapeContextSchema,
  TapeContextV2Schema,
  XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION,
  tapeContextForCandidate,
  tapeContextV2ForCandidate,
  tapeContextV2FromEvidence,
  type TapeContextV2Bar,
  type TapeContextV2Input,
  type XenonTapeContextV2,
} from './xenon-tape-context'
import {
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  makeXenonFeatureInputs,
  sampleXenonChart,
  xenonTestSession,
} from './xenon-observed.test-support'
import { OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS } from './xenon-risk.test-support'

const SESSION_OPEN_AT = '2026-12-28T14:30:00.000Z'
const WINDOW_END_AT = '2026-12-28T16:30:00.000Z'
const OBSERVED_AT = '2026-12-28T16:30:01.000Z'
const WINDOW_END_MS = Date.parse(WINDOW_END_AT)
const MINUTE_MS = 60_000

const minuteIso = (minutesAgo: number): string => new Date(WINDOW_END_MS - minutesAgo * MINUTE_MS).toISOString()

const makeBar = (
  minutesAgo: number,
  ohlc: {
    readonly open: number
    readonly high?: number
    readonly low?: number
    readonly close: number
    readonly volume?: number
  },
  overrides: Partial<TapeContextV2Bar> = {},
): TapeContextV2Bar => {
  const eventAt = overrides.eventAt ?? minuteIso(minutesAgo)
  const ingestedAt = overrides.ingestedAt ?? new Date(Date.parse(eventAt) + MINUTE_MS + 50).toISOString()
  return {
    symbol: overrides.symbol ?? 'AMD',
    eventAt,
    ingestedAt,
    marketSession: overrides.marketSession ?? 'regular',
    final: overrides.final ?? true,
    open: ohlc.open,
    high: ohlc.high ?? Math.max(ohlc.open, ohlc.close) + 0.01,
    low: ohlc.low ?? Math.min(ohlc.open, ohlc.close) - 0.01,
    close: ohlc.close,
    volume: ohlc.volume ?? 1_000,
  }
}

const makeContiguousBars = (
  count: number,
  spec: (minutesAgo: number) => {
    readonly open: number
    readonly high?: number
    readonly low?: number
    readonly close: number
    readonly volume?: number
  },
): TapeContextV2Bar[] => {
  const bars: TapeContextV2Bar[] = []
  for (let m = count; m >= 1; m -= 1) {
    bars.push(makeBar(m, spec(m)))
  }
  return bars
}

const makeV2Input = (overrides: Partial<TapeContextV2Input> = {}): TapeContextV2Input => ({
  symbol: 'AMD',
  side: 'LONG',
  observedAt: OBSERVED_AT,
  sessionOpenAt: SESSION_OPEN_AT,
  windowEndAt: WINDOW_END_AT,
  maximumQuoteAgeMs: 10_000,
  bars: makeContiguousBars(30, (m) => {
    const step = 30 - m
    const open = 100 + step * 0.02
    const close = open + 0.02
    return { open, high: close + 0.01, low: open - 0.01, close, volume: m <= 15 ? 1_200 : 1_000 }
  }),
  quote: {
    symbol: 'AMD',
    bidPrice: 100.59,
    askPrice: 100.61,
    bidSize: 400,
    askSize: 400,
    eventAt: '2026-12-28T16:30:00.500Z',
    ingestedAt: '2026-12-28T16:30:00.550Z',
  },
  latestTrade: {
    symbol: 'AMD',
    price: 100.6,
    size: 100,
    eventAt: '2026-12-28T16:30:00.500Z',
    ingestedAt: '2026-12-28T16:30:00.550Z',
  },
  ...overrides,
})

const collectQuestionStrings = (questions: Readonly<Record<string, V59XenonQuestion>>): readonly string[] => {
  const out: string[] = []
  for (const q of Object.values(questions)) {
    out.push(q.instructions.question, ...q.instructions.inspect)
    if (q.instructions.focus !== undefined) out.push(q.instructions.focus)
    if (q.type === 'noul') {
      out.push(q.criteria.true, q.criteria.false)
    } else if (q.type === 'choice') {
      for (const crit of Object.values(q.criteria)) {
        out.push(crit.what, crit.not_for, ...(crit.examples ?? []))
      }
    } else {
      for (const level of q.criteria) {
        out.push(level.what, ...level.examples)
      }
    }
  }
  return out
}

const makeFeatures = (
  tag: XenonOrderTag = 'P2_MID_SEMI',
  side: XenonDirection = 'LONG',
  extra: Partial<XenonFeatureInputs> = {},
): XenonFeatureInputs => ({
  ...makeXenonFeatureInputs({
    symbol: tag.endsWith('_ETF') ? 'QQQ' : 'NVDA',
    tag,
    side,
    stopBps: tag.startsWith('F3_W1A_') ? 300 : 150,
  }),
  ...extra,
})

const makeV2Tape = (overrides: Partial<XenonTapeContextV2> = {}): XenonTapeContextV2 => ({
  schemaVersion: XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION,
  thirtyToFifteenMinutePath: 'FAVORABLE_FOLLOW_THROUGH',
  fiveToOneMinutePath: 'FAVORABLE_FOLLOW_THROUGH',
  latestOneMinuteMoveVsVolatility: 'WITHIN_VOLATILITY',
  recentWindowRangeLocation: 'AT_HIGH',
  fifteenMinuteVsPriorShareVolume: 'NORMAL',
  latestPrintVsQuote: 'INSIDE_SPREAD',
  ...overrides,
})

describe('V60 tape context v2 semantic proof', () => {
  test('eliminates nested open-to-close gap inversion for LONG and mirrored SHORT', () => {
    const risingWithGapUpRedBar = makeContiguousBars(5, (m) => {
      if (m === 5) return { open: 100.0, close: 100.1 }
      if (m === 4) return { open: 100.1, close: 100.2 }
      if (m === 3) return { open: 100.2, close: 100.3 }
      if (m === 2) return { open: 100.3, close: 100.4 }
      return { open: 100.46, high: 100.47, low: 100.44, close: 100.45 }
    })

    // Prove retained v1 emits UP_REVERSED_DOWN on the exact same monotonically rising closes.
    const ret5 = (100.45 / 100.0 - 1) * 10_000
    const ret1 = (100.45 / 100.46 - 1) * 10_000
    const retainedV1 = tapeContextForCandidate({
      symbol: 'AMD',
      observedAt: OBSERVED_AT,
      windowEndAt: WINDOW_END_AT,
      lastBarEventAt: minuteIso(1),
      lastClose: 100.45,
      maximumQuoteAgeMs: 10_000,
      session: { observedAt: OBSERVED_AT, completedBarWindowEndsAt: WINDOW_END_AT },
      candidate: {
        symbol: 'AMD',
        priceWindow: {
          contextStartAt: minuteIso(5),
          contextEndAt: WINDOW_END_AT,
          observedBarCount: 5,
          expectedBarCount: 5,
          missingMinuteAt: [],
          rangeLow: 99.99,
          rangeHigh: 100.47,
          totalVolume: 5_000,
        },
        returnsBps: { '1': ret1, '5': ret5, '15': null, '30': null },
        minuteLogReturnVolatilityBps: 5,
        recent15mVolumeToPrior15m: null,
        quote: { bid: 100.44, ask: 100.46, bidSize: 100, askSize: 100, ageMs: 500 },
        latestTrade: { price: 100.45, size: 100, ageMs: 500 },
      },
    })
    expect(retainedV1.fiveToOneMinutePath).toBe('UP_REVERSED_DOWN')

    expect(
      tapeContextV2ForCandidate(makeV2Input({ side: 'LONG', bars: risingWithGapUpRedBar })).fiveToOneMinutePath,
    ).toBe('FAVORABLE_FOLLOW_THROUGH')
    expect(
      tapeContextV2ForCandidate(makeV2Input({ side: 'SHORT', bars: risingWithGapUpRedBar })).fiveToOneMinutePath,
    ).toBe('ADVERSE_FOLLOW_THROUGH')

    const fallingWithGapDownGreenBar = makeContiguousBars(5, (m) => {
      if (m === 5) return { open: 100.5, close: 100.4 }
      if (m === 4) return { open: 100.4, close: 100.3 }
      if (m === 3) return { open: 100.3, close: 100.2 }
      if (m === 2) return { open: 100.2, close: 100.1 }
      return { open: 100.04, high: 100.06, low: 100.03, close: 100.05 }
    })
    expect(
      tapeContextV2ForCandidate(makeV2Input({ side: 'SHORT', bars: fallingWithGapDownGreenBar })).fiveToOneMinutePath,
    ).toBe('FAVORABLE_FOLLOW_THROUGH')
    expect(
      tapeContextV2ForCandidate(makeV2Input({ side: 'LONG', bars: fallingWithGapDownGreenBar })).fiveToOneMinutePath,
    ).toBe('ADVERSE_FOLLOW_THROUGH')
  })

  test('distinguishes pullback from reversal across disjoint 5m->1m and 30m->15m legs without invented thresholds', () => {
    const pullback5m = makeContiguousBars(5, (m) => {
      if (m === 5) return { open: 100.0, close: 100.1 }
      if (m === 4) return { open: 100.1, close: 100.22 }
      if (m === 3) return { open: 100.22, close: 100.34 }
      if (m === 2) return { open: 100.34, close: 100.45 }
      return { open: 100.45, close: 100.43 }
    })

    // Prove retained v1 mislabels a -2bp pullback inside a +43bp rally as UP_REVERSED_DOWN.
    const v1Pullback = tapeContextForCandidate({
      symbol: 'AMD',
      observedAt: OBSERVED_AT,
      windowEndAt: WINDOW_END_AT,
      lastBarEventAt: minuteIso(1),
      lastClose: 100.43,
      maximumQuoteAgeMs: 10_000,
      session: { observedAt: OBSERVED_AT, completedBarWindowEndsAt: WINDOW_END_AT },
      candidate: {
        symbol: 'AMD',
        priceWindow: {
          contextStartAt: minuteIso(5),
          contextEndAt: WINDOW_END_AT,
          observedBarCount: 5,
          expectedBarCount: 5,
          missingMinuteAt: [],
          rangeLow: 99.99,
          rangeHigh: 100.46,
          totalVolume: 5_000,
        },
        returnsBps: {
          '1': (100.43 / 100.45 - 1) * 10_000,
          '5': (100.43 / 100.0 - 1) * 10_000,
          '15': null,
          '30': null,
        },
        minuteLogReturnVolatilityBps: 5,
        recent15mVolumeToPrior15m: null,
        quote: { bid: 100.42, ask: 100.44, bidSize: 100, askSize: 100, ageMs: 500 },
        latestTrade: { price: 100.43, size: 100, ageMs: 500 },
      },
    })
    expect(v1Pullback.fiveToOneMinutePath).toBe('UP_REVERSED_DOWN')

    expect(tapeContextV2ForCandidate(makeV2Input({ side: 'LONG', bars: pullback5m })).fiveToOneMinutePath).toBe(
      'FAVORABLE_PULLBACK',
    )
    expect(tapeContextV2ForCandidate(makeV2Input({ side: 'SHORT', bars: pullback5m })).fiveToOneMinutePath).toBe(
      'ADVERSE_PULLBACK',
    )

    const reversal5m = makeContiguousBars(5, (m) => {
      if (m === 5) return { open: 100.0, close: 100.05 }
      if (m === 4) return { open: 100.05, close: 100.08 }
      if (m === 3) return { open: 100.08, close: 100.12 }
      if (m === 2) return { open: 100.12, close: 100.15 }
      return { open: 100.15, close: 99.9 }
    })
    expect(tapeContextV2ForCandidate(makeV2Input({ side: 'LONG', bars: reversal5m })).fiveToOneMinutePath).toBe(
      'FAVORABLE_REVERSED_ADVERSE',
    )
    expect(tapeContextV2ForCandidate(makeV2Input({ side: 'SHORT', bars: reversal5m })).fiveToOneMinutePath).toBe(
      'ADVERSE_REVERSED_FAVORABLE',
    )

    const pullback30m = makeContiguousBars(30, (m) => {
      if (m === 30) return { open: 100.0, close: 100.05 }
      if (m > 16) {
        const prev = 100.0 + (30 - m) * 0.03
        return { open: prev, close: prev + 0.03 }
      }
      if (m === 16) return { open: 100.42, close: 100.45 }
      const step = 16 - m
      const open = 100.45 - (step - 1) * 0.005
      return { open, close: open - 0.005 }
    })
    expect(tapeContextV2ForCandidate(makeV2Input({ side: 'LONG', bars: pullback30m })).thirtyToFifteenMinutePath).toBe(
      'FAVORABLE_PULLBACK',
    )
    expect(tapeContextV2ForCandidate(makeV2Input({ side: 'SHORT', bars: pullback30m })).thirtyToFifteenMinutePath).toBe(
      'ADVERSE_PULLBACK',
    )

    const reversal30m = makeContiguousBars(30, (m) => {
      if (m > 16) {
        const open = 100.0 + (30 - m) * 0.01
        return { open, close: open + 0.01 }
      }
      if (m === 16) return { open: 100.14, close: 100.15 }
      const step = 16 - m
      const open = 100.15 - (step - 1) * 0.02
      return { open, close: open - 0.02 }
    })
    expect(tapeContextV2ForCandidate(makeV2Input({ side: 'LONG', bars: reversal30m })).thirtyToFifteenMinutePath).toBe(
      'FAVORABLE_REVERSED_ADVERSE',
    )
    expect(tapeContextV2ForCandidate(makeV2Input({ side: 'SHORT', bars: reversal30m })).thirtyToFifteenMinutePath).toBe(
      'ADVERSE_REVERSED_FAVORABLE',
    )
  })

  test('fails closed on irregular or missing bars while preserving valid shorter contiguous tails and RMS volatility', () => {
    const missingMid5m = [makeBar(5, { open: 100.0, close: 100.1 }), makeBar(1, { open: 100.1, close: 100.2 })]
    const missingMidResult = tapeContextV2ForCandidate(makeV2Input({ bars: missingMid5m }))
    expect(missingMidResult).toMatchObject({
      thirtyToFifteenMinutePath: 'UNAVAILABLE',
      fiveToOneMinutePath: 'UNAVAILABLE',
      latestOneMinuteMoveVsVolatility: 'UNAVAILABLE',
      recentWindowRangeLocation: 'UNAVAILABLE',
      fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
    })

    // Gap at T-20 invalidates 30m fields while keeping the complete 5m tail and prior RMS volatility.
    const gapAt20 = makeContiguousBars(30, (m) => {
      const open = 100 + (30 - m) * 0.02
      return { open, close: open + 0.02 }
    }).filter((bar) => bar.eventAt !== minuteIso(20))
    const gapAt20Result = tapeContextV2ForCandidate(makeV2Input({ bars: gapAt20 }))
    expect(gapAt20Result.thirtyToFifteenMinutePath).toBe('UNAVAILABLE')
    expect(gapAt20Result.fifteenMinuteVsPriorShareVolume).toBe('UNAVAILABLE')
    expect(gapAt20Result.recentWindowRangeLocation).toBe('UNAVAILABLE')
    expect(gapAt20Result.fiveToOneMinutePath).toBe('FAVORABLE_FOLLOW_THROUGH')
    expect(gapAt20Result.latestOneMinuteMoveVsVolatility).toBe('WITHIN_VOLATILITY')

    // Odd-minute sparse bars leaving only 1 adjacent pair fail closed on volatility.
    const onlyOnePair = [
      makeBar(5, { open: 100.0, close: 100.0 }),
      makeBar(3, { open: 100.0, close: 100.1 }),
      makeBar(2, { open: 100.1, close: 100.1 }),
      makeBar(1, { open: 100.1, close: 100.2 }),
    ]
    expect(tapeContextV2ForCandidate(makeV2Input({ bars: onlyOnePair })).latestOneMinuteMoveVsVolatility).toBe(
      'UNAVAILABLE',
    )

    // Steady constant log-return ramp: RMS vol equals the step (not std=0!), so latest move is WITHIN_VOLATILITY.
    const steadyRamp = makeContiguousBars(10, (m) => {
      const k = 10 - m
      const open = 100 * Math.exp(k * 0.0003)
      const close = 100 * Math.exp((k + 1) * 0.0003)
      return { open, close }
    })
    expect(tapeContextV2ForCandidate(makeV2Input({ bars: steadyRamp })).latestOneMinuteMoveVsVolatility).toBe(
      'WITHIN_VOLATILITY',
    )

    const shockRamp = makeContiguousBars(10, (m) => {
      const k = 10 - m
      const open = 100 * Math.exp(k * 0.0003)
      const close = m === 1 ? open * Math.exp(0.0009) : 100 * Math.exp((k + 1) * 0.0003)
      return { open, close }
    })
    expect(tapeContextV2ForCandidate(makeV2Input({ bars: shockRamp })).latestOneMinuteMoveVsVolatility).toBe(
      'OUTSIZED_VS_VOLATILITY',
    )

    const flatBars = makeContiguousBars(10, () => ({ open: 100, high: 100, low: 100, close: 100 }))
    expect(tapeContextV2ForCandidate(makeV2Input({ bars: flatBars })).latestOneMinuteMoveVsVolatility).toBe('FLAT')

    // Corrupt bar inputs fail closed.
    const baseBars = makeContiguousBars(10, (m) => ({ open: 100 + (10 - m) * 0.02, close: 100.02 + (10 - m) * 0.02 }))
    const corruptCases: TapeContextV2Bar[][] = [
      [...baseBars, makeBar(2, { open: 100, close: 100.1 })], // duplicate bar
      baseBars.map((b, idx) => (idx === baseBars.length - 1 ? { ...b, final: false } : b)),
      baseBars.map((b, idx) => (idx === baseBars.length - 1 ? { ...b, marketSession: 'extended' } : b)),
      baseBars.map((b, idx) => (idx === baseBars.length - 1 ? { ...b, eventAt: '2026-12-28T16:29:00.500Z' } : b)),
      baseBars.map((b, idx) => (idx === baseBars.length - 1 ? { ...b, ingestedAt: '2026-12-28T16:30:01.001Z' } : b)),
    ]
    for (const badBars of corruptCases) {
      expect(tapeContextV2ForCandidate(makeV2Input({ bars: badBars }))).toMatchObject({
        thirtyToFifteenMinutePath: 'UNAVAILABLE',
        fiveToOneMinutePath: 'UNAVAILABLE',
        latestOneMinuteMoveVsVolatility: 'UNAVAILABLE',
        recentWindowRangeLocation: 'UNAVAILABLE',
        fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
        latestPrintVsQuote: 'INSIDE_SPREAD',
      })
    }
  })

  test('orders print vs quote timestamps strictly so prior prints cannot masquerade as aggressor crossing', () => {
    // Print BEFORE changed quote (trade at 16:30:00.200Z, quote at 16:30:00.500Z).
    const retainedPriorAbove = tapeContextForCandidate({
      symbol: 'AMD',
      observedAt: OBSERVED_AT,
      windowEndAt: WINDOW_END_AT,
      lastBarEventAt: minuteIso(1),
      lastClose: 100.01,
      maximumQuoteAgeMs: 10_000,
      session: { observedAt: OBSERVED_AT, completedBarWindowEndsAt: WINDOW_END_AT },
      candidate: {
        symbol: 'AMD',
        priceWindow: {
          contextStartAt: minuteIso(5),
          contextEndAt: WINDOW_END_AT,
          observedBarCount: 5,
          expectedBarCount: 5,
          missingMinuteAt: [],
          rangeLow: 99.9,
          rangeHigh: 100.1,
          totalVolume: 5_000,
        },
        returnsBps: { '1': 1, '5': 5, '15': null, '30': null },
        minuteLogReturnVolatilityBps: 5,
        recent15mVolumeToPrior15m: null,
        quote: { bid: 100.0, ask: 100.02, bidSize: 100, askSize: 100, ageMs: 500 },
        latestTrade: { price: 100.05, size: 100, ageMs: 800 },
      },
    })
    expect(retainedPriorAbove.latestPrintVsQuote).toBe('ABOVE_ASK')

    const priorCases: readonly [number, number, number, XenonTapeContextV2['latestPrintVsQuote']][] = [
      [100.05, 100.0, 100.02, 'QUOTE_BELOW_PRIOR_PRINT'],
      [100.0, 100.03, 100.05, 'QUOTE_ABOVE_PRIOR_PRINT'],
      [100.02, 100.0, 100.02, 'PRIOR_PRINT_IN_LATER_QUOTE'],
      [100.01, 100.0, 100.02, 'PRIOR_PRINT_IN_LATER_QUOTE'],
    ]
    for (const [price, bidPrice, askPrice, expected] of priorCases) {
      const res = tapeContextV2ForCandidate(
        makeV2Input({
          quote: {
            symbol: 'AMD',
            bidPrice,
            askPrice,
            bidSize: 100,
            askSize: 100,
            eventAt: '2026-12-28T16:30:00.500Z',
            ingestedAt: '2026-12-28T16:30:00.550Z',
          },
          latestTrade: {
            symbol: 'AMD',
            price,
            size: 100,
            eventAt: '2026-12-28T16:30:00.200Z',
            ingestedAt: '2026-12-28T16:30:00.250Z',
          },
        }),
      )
      expect(res.latestPrintVsQuote).toBe(expected)
    }

    // Print AFTER earlier quote (quote at 16:30:00.200Z, trade at 16:30:00.500Z).
    const afterQuoteCases: readonly [number, number, number, XenonTapeContextV2['latestPrintVsQuote']][] = [
      [100.05, 100.0, 100.02, 'PRINT_ABOVE_EARLIER_QUOTE'],
      [99.98, 100.0, 100.02, 'PRINT_BELOW_EARLIER_QUOTE'],
      [100.02, 100.0, 100.02, 'AT_ASK'],
      [100.0, 100.0, 100.02, 'AT_BID'],
      [100.01, 100.0, 100.02, 'INSIDE_SPREAD'],
      [100.0, 100.0, 100.0, 'AT_LOCKED_QUOTE'],
    ]
    for (const [price, bidPrice, askPrice, expected] of afterQuoteCases) {
      const res = tapeContextV2ForCandidate(
        makeV2Input({
          quote: {
            symbol: 'AMD',
            bidPrice,
            askPrice,
            bidSize: 100,
            askSize: 100,
            eventAt: '2026-12-28T16:30:00.200Z',
            ingestedAt: '2026-12-28T16:30:00.250Z',
          },
          latestTrade: {
            symbol: 'AMD',
            price,
            size: 100,
            eventAt: '2026-12-28T16:30:00.500Z',
            ingestedAt: '2026-12-28T16:30:00.550Z',
          },
        }),
      )
      expect(res.latestPrintVsQuote).toBe(expected)
    }

    // Simultaneous timestamps emit exact quote-relative classification.
    const sameTsCases: readonly [number, number, number, XenonTapeContextV2['latestPrintVsQuote']][] = [
      [100.03, 100.0, 100.02, 'ABOVE_ASK'],
      [100.02, 100.0, 100.02, 'AT_ASK'],
      [100.01, 100.0, 100.02, 'INSIDE_SPREAD'],
      [100.0, 100.0, 100.02, 'AT_BID'],
      [100.0, 100.0, 100.0, 'AT_LOCKED_QUOTE'],
      [99.99, 100.0, 100.02, 'BELOW_BID'],
    ]
    for (const [price, bidPrice, askPrice, expected] of sameTsCases) {
      const res = tapeContextV2ForCandidate(
        makeV2Input({
          quote: {
            symbol: 'AMD',
            bidPrice,
            askPrice,
            bidSize: 100,
            askSize: 100,
            eventAt: '2026-12-28T16:30:00.500Z',
            ingestedAt: '2026-12-28T16:30:00.550Z',
          },
          latestTrade: {
            symbol: 'AMD',
            price,
            size: 100,
            eventAt: '2026-12-28T16:30:00.500Z',
            ingestedAt: '2026-12-28T16:30:00.550Z',
          },
        }),
      )
      expect(res.latestPrintVsQuote).toBe(expected)
    }

    // Invalid, stale (including sub-ms boundary), future, wrong-symbol, or excluded fail closed.
    const invalidInputs: Partial<TapeContextV2Input>[] = [
      {
        quote: {
          symbol: 'AMD',
          bidPrice: 100,
          askPrice: 100.02,
          bidSize: 100,
          askSize: 100,
          eventAt: '2026-12-28T16:29:50.999999Z', // 10,000.001ms old
        },
      },
      {
        latestTrade: {
          symbol: 'AMD',
          price: 100.01,
          size: 100,
          eventAt: '2026-12-28T16:30:01.000001Z', // future eventAt
        },
      },
      {
        quote: {
          symbol: 'AMD',
          bidPrice: 100,
          askPrice: 100.02,
          bidSize: 100,
          askSize: 100,
          eventAt: '2026-12-28T16:30:00.500Z',
          ingestedAt: '2026-12-28T16:30:01.000001Z', // future ingestedAt
        },
      },
      {
        latestTrade: {
          symbol: 'AMD',
          price: 100.01,
          size: 0,
          eventAt: '2026-12-28T16:30:00.500Z',
        },
      },
      {
        quote: {
          symbol: 'AMD',
          bidPrice: 100.03,
          askPrice: 100.02,
          bidSize: 100,
          askSize: 100,
          eventAt: '2026-12-28T16:30:00.500Z',
        },
      },
      {
        quote: {
          symbol: 'QQQ',
          bidPrice: 100,
          askPrice: 100.02,
          bidSize: 100,
          askSize: 100,
          eventAt: '2026-12-28T16:30:00.500Z',
        },
      },
      { excluded: true },
    ]
    for (const override of invalidInputs) {
      expect(tapeContextV2ForCandidate(makeV2Input(override)).latestPrintVsQuote).toBe('UNAVAILABLE')
    }
  })

  test('aligns LONG and SHORT question wording, preserves 12 independent questions, byte budgets, and jaggedness lint', () => {
    expect(XENON_V60_TAPE_V2_QUESTION_SET_SCHEMA_VERSION).toBe('bayn.xenon-jev-v60-tape-v2-questions.v1')
    expect(v60TapeV2XenonQuestionSetFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(v60TapeV2XenonJevPolicyHash).not.toBe(v60XenonJevPolicyHash)
    expect(v60TapeV2XenonJevPolicyHash).not.toBe(v59XenonJevPolicyHash)

    const longQ = buildV60TapeV2XenonQuestions('LONG', 'CHART_WITH_OBSERVED_MARKET')
    const shortQ = buildV60TapeV2XenonQuestions('SHORT', 'CHART_WITH_OBSERVED_MARKET')

    expect(longQ[V59_XENON_QUESTION_NAMES.tapeQuality]?.instructions.inspect).toEqual([
      '`chart`',
      '`candidate.tapeContext`',
      '`candidate.observedMarket`',
    ])
    expect(longQ[V59_XENON_QUESTION_NAMES.tapeQuality]?.instructions.focus).toContain('descriptive')
    expect(shortQ[V59_XENON_QUESTION_NAMES.tapeQuality]?.instructions.focus).toContain('descriptive')

    const longRegime = longQ[V59_XENON_QUESTION_NAMES.tapeRegime]
    const shortRegime = shortQ[V59_XENON_QUESTION_NAMES.tapeRegime]
    expect(longRegime?.type).toBe('choice')
    expect(shortRegime?.type).toBe('choice')
    if (longRegime?.type === 'choice' && shortRegime?.type === 'choice') {
      expect(longRegime.criteria['orderly_directional']?.examples?.[0]).toContain('green')
      expect(longRegime.criteria['orderly_directional']?.examples?.[0]).toContain('upward')
      expect(shortRegime.criteria['orderly_directional']?.examples?.[0]).toContain('red')
      expect(shortRegime.criteria['orderly_directional']?.examples?.[0]).toContain('downward')
    }

    const longExhaust = longQ[V59_XENON_QUESTION_NAMES.exhaustionChase]
    const shortExhaust = shortQ[V59_XENON_QUESTION_NAMES.exhaustionChase]
    expect(longExhaust?.type).toBe('noul')
    expect(shortExhaust?.type).toBe('noul')
    if (longExhaust?.type === 'noul' && shortExhaust?.type === 'noul') {
      expect(longExhaust.criteria.true).toContain('opposing highs')
      expect(shortExhaust.criteria.true).toContain('opposing lows')
    }

    for (const tag of V59_XENON_ORDER_TAGS) {
      for (const side of ['LONG', 'SHORT'] as const) {
        for (const mode of XENON_V60_EVIDENCE_MODES) {
          const features = makeFeatures(
            tag,
            side,
            mode === 'CHART_WITH_OBSERVED_MARKET' ? { tapeContext: makeV2Tape() } : {},
          )
          const built = Result.getOrThrow(
            buildV59XenonJevRequest({
              features,
              pngBase64: sampleXenonChart.dataBase64,
              pngHash: sampleXenonChart.pngHash,
              questionSet: 'v60_tape_v2',
            }),
          )
          const compact = Result.getOrThrow(
            buildV59XenonJevRequestCompact({
              features,
              pngBase64: sampleXenonChart.dataBase64,
              pngHash: sampleXenonChart.pngHash,
              questionSet: 'v60_tape_v2',
            }),
          )
          expect(compact.requestHash).toBe(built.requestHash)
          expect(built.request.model).toBe(V59_XENON_JEV_MODEL)
          expect(built.questionCount).toBe(12)
          expect(Object.keys(built.request.questions).sort()).toEqual(Object.values(V59_XENON_QUESTION_NAMES).sort())
          expect(lintV59XenonJevRequest(built.request)).toEqual([])
          const types = Object.values(built.request.questions).map((q) => q.type)
          expect(types.filter((t) => t === 'noul')).toHaveLength(7)
          expect(types.filter((t) => t === 'choice')).toHaveLength(2)
          expect(types.filter((t) => t === 'score')).toHaveLength(3)
          for (const [choiceName, companionName] of Object.entries(V59_CHOICE_COMPANION_NOULS)) {
            expect(built.request.questions[choiceName]?.type).toBe('choice')
            expect(built.request.questions[companionName]?.type).toBe('noul')
          }
          expect(Buffer.byteLength(JSON.stringify(built.request.state), 'utf8')).toBeLessThan(4_096)

          const reversed = Result.getOrThrow(reverseV59ChoiceOptions(built.request, 'v60_tape_v2'))
          expect(reversed.requestHash).toBe(built.requestHash)
          expect(built.policyHash).toBe(v60TapeV2XenonJevPolicyHash)
          expect(reversed.policyHash).toBe(v60TapeV2XenonJevPolicyHash)
          expect(reversed.wireOrderHash).not.toBe(built.wireOrderHash)
          if (mode === 'CHART_WITH_OBSERVED_MARKET' || side === 'SHORT') {
            expect(Result.getOrThrow(reverseV59ChoiceOptions(built.request)).policyHash).toBe(
              v60TapeV2XenonJevPolicyHash,
            )
          }
          expect(Result.getOrThrow(prepareJevRequest(built.request)).requestHash).toBe(built.requestHash)

          for (const text of collectQuestionStrings(built.request.questions)) {
            expect(/[0-9]/.test(text)).toBe(false)
          }
        }
      }
    }

    // Verify every literal in TapeContextV2Schema fits byte budget and passes jaggedness lint.
    const baseTape = makeV2Tape()
    expect(Buffer.byteLength(JSON.stringify(baseTape), 'utf8')).toBeLessThan(TAPE_CONTEXT_MAX_BYTES)
    const fields = TapeContextV2Schema.fields
    for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
      const ast = fields[key].ast as unknown as {
        readonly literal?: string
        readonly types?: readonly { readonly literal: string }[]
      }
      const literals =
        ast.types !== undefined ? ast.types.map((t) => t.literal) : ast.literal !== undefined ? [ast.literal] : []
      for (const value of literals) {
        const tape = { ...baseTape, [key]: value } as XenonTapeContextV2
        expect(Buffer.byteLength(JSON.stringify(tape), 'utf8')).toBeLessThan(TAPE_CONTEXT_MAX_BYTES)
        const req = Result.getOrThrow(
          buildV59XenonJevRequestCompact({
            features: makeFeatures('P2_MID_SEMI', 'LONG', { tapeContext: tape }),
            pngBase64: sampleXenonChart.dataBase64,
            pngHash: sampleXenonChart.pngHash,
            questionSet: 'v60_tape_v2',
          }),
        )
        expect(lintV59XenonJevRequest(req.request)).toEqual([])
      }
    }

    // Verify v1 tape literals remain untouched.
    expect(Object.keys(TapeContextSchema.fields)).not.toContain('schemaVersion')
  })

  test('runs end-to-end under candidateJevProtocolV60TapeV2Document, isolates versions, and preserves golden hashes', () => {
    // Identical raw uptrend snapshot yields FAVORABLE on LONG and ADVERSE on SHORT.
    const uptrend = makeObservedEntryFixture({
      protocolDocument: candidateJevProtocolV60TapeV2Document,
      retFor: (symbol) =>
        symbol === 'AMD' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? -80 : 15,
    })
    const { built: amdOn } = buildObservedCandidateRequest(uptrend.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const amdState = amdOn.jevRequest.state as {
      readonly candidate: { readonly direction: string; readonly tapeContext: XenonTapeContextV2 }
    }
    expect(amdState.candidate.direction).toBe('LONG')
    expect(amdState.candidate.tapeContext.schemaVersion).toBe(XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION)
    expect(amdState.candidate.tapeContext.fiveToOneMinutePath).toBe('FAVORABLE_FOLLOW_THROUGH')
    expect(amdOn.policyHash).toBe(v60TapeV2XenonJevPolicyHash)

    const { built: amdOff } = buildObservedCandidateRequest(uptrend.owned.verified, OBSERVED_OFF_FLAGS)
    const offState = amdOff.jevRequest.state as { readonly candidate: { readonly tapeContext?: unknown } }
    expect(offState.candidate.tapeContext).toBeUndefined()

    const resp = makeV59Response(amdOn.jevRequest)
    expect(Result.isSuccess(decodeV59JevResponse(amdOn.jevRequest, resp))).toBe(true)
    const decision = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60TapeV2Document,
      request: amdOn.jevRequest,
      rawResponse: resp,
      symbol: 'AMD',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(decision.admitted).toBe(true)

    const expiresAt = new Date(Date.parse(uptrend.observedAt) + uptrend.protocol.inferenceValidityMs).toISOString()
    const batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(uptrend.owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(batch.plan.candidates.some((c) => c.status === JevCandidatePlanStatus.Requested)).toBe(true)

    // Strict version isolation: reject v1 tape on v60_tape_v2 and v2 tape on retained v60.
    const contexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(uptrend.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    const amdCtx = contexts.find((c) => c.order.symbol === 'AMD')!
    const amdEntryInput = Result.getOrThrow(xenonV59RequestFromObservation(uptrend.owned.verified, amdCtx))
    const v2WithV1Tape = structuredClone(amdEntryInput.input) as unknown as {
      numericalState: { xenonCandidate: { featureInputs: { tapeContext: unknown } } }
    }
    v2WithV1Tape.numericalState.xenonCandidate.featureInputs.tapeContext = {
      thirtyToFifteenMinutePath: 'UP_REVERSED_DOWN',
      fiveToOneMinutePath: 'UP_REVERSED_DOWN',
      latestOneMinuteMoveVsVolatility: 'WITHIN_VOLATILITY',
      recentWindowRangeLocation: 'UPPER_THIRD',
      fifteenMinuteVsPriorShareVolume: 'NORMAL',
      latestPrintVsQuote: 'AT_ASK',
    }
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(v2WithV1Tape as never))).toBe(true)

    const retainedV60 = makeObservedEntryFixture({ protocolDocument: candidateJevProtocolV60Document })
    const { entryInput: retainedEntry } = buildObservedCandidateRequest(
      retainedV60.owned.verified,
      OBSERVED_ON_FLAGS,
      'AMD',
    )
    const v1WithV2Tape = structuredClone(retainedEntry.input) as unknown as {
      numericalState: { xenonCandidate: { featureInputs: { tapeContext: unknown } } }
    }
    v1WithV2Tape.numericalState.xenonCandidate.featureInputs.tapeContext = makeV2Tape()
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(v1WithV2Tape as never))).toBe(true)

    // End-to-end SHORT downtrend fixture under candidateJevProtocolV60TapeV2Document.
    const downtrend = makeObservedEntryFixture({
      protocolDocument: candidateJevProtocolV60TapeV2Document,
      retFor: (symbol) =>
        symbol === 'AMD' ? -95 : symbol === 'MSFT' ? -85 : symbol === 'QQQ' ? -35 : symbol === 'NVDA' ? -2 : -15,
    })
    const { built: amdShort } = buildObservedCandidateRequest(downtrend.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const shortState = amdShort.jevRequest.state as {
      readonly candidate: { readonly direction: string; readonly tapeContext: XenonTapeContextV2 }
    }
    expect(shortState.candidate.direction).toBe('SHORT')
    expect(shortState.candidate.tapeContext.schemaVersion).toBe(XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION)
    expect(shortState.candidate.tapeContext.fiveToOneMinutePath).toBe('FAVORABLE_FOLLOW_THROUGH')
    expect(amdShort.policyHash).toBe(v60TapeV2XenonJevPolicyHash)
    expect(lintV59XenonJevRequest(amdShort.jevRequest)).toEqual([])
    const shortRegime = amdShort.jevRequest.questions[V59_XENON_QUESTION_NAMES.tapeRegime]
    if (shortRegime?.type === 'choice') {
      expect(shortRegime.criteria['orderly_directional']?.examples?.[0]).toContain('red')
      expect(shortRegime.criteria['orderly_directional']?.examples?.[0]).toContain('downward')
    }
    const shortExhaust = amdShort.jevRequest.questions[V59_XENON_QUESTION_NAMES.exhaustionChase]
    if (shortExhaust?.type === 'noul') {
      expect(shortExhaust.criteria.true).toContain('opposing lows')
    }
    expect(amdShort.jevRequest.questions[V59_XENON_QUESTION_NAMES.tapeQuality]?.instructions.focus).toContain(
      'descriptive',
    )
    const shortDecision = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60TapeV2Document,
      request: amdShort.jevRequest,
      rawResponse: makeV59Response(amdShort.jevRequest),
      symbol: 'AMD',
      tag: 'P2_MID_SEMI',
      side: 'SHORT',
    })
    expect(shortDecision.admitted).toBe(true)

    // Mixed V60 / V60-tape-v2 batch must fail closed.
    const msftCtx = contexts.find((c) => c.order.symbol === 'MSFT') ?? contexts[0]!
    const { entryInput: retainedMsft } = buildObservedCandidateRequest(
      retainedV60.owned.verified,
      OBSERVED_ON_FLAGS,
      msftCtx.order.symbol,
    )
    const binding = {
      schemaVersion: JevBatchPlanVersion.V8,
      cycleId: batch.plan.cycleId,
      authorityGenerationHash: batch.plan.authorityGenerationHash,
      observationHash: batch.plan.observationHash,
      protocolHash: batch.plan.protocolHash,
      snapshotId: batch.plan.snapshotId,
      observedAt: batch.plan.observedAt,
      expiresAt: batch.plan.expiresAt,
    }
    const reqV2 = Result.getOrThrow(
      prepareJevEvaluationRequest(
        {
          schemaVersion: 'bayn.jev-evaluation-request.v3',
          cycleId: binding.cycleId,
          authorityGenerationHash: binding.authorityGenerationHash,
          snapshotId: binding.snapshotId,
          symbol: amdCtx.order.symbol,
          observedAt: binding.observedAt,
          expiresAt: binding.expiresAt,
        },
        amdEntryInput,
      ),
    )
    const reqV1 = Result.getOrThrow(
      prepareJevEvaluationRequest(
        {
          schemaVersion: 'bayn.jev-evaluation-request.v3',
          cycleId: binding.cycleId,
          authorityGenerationHash: binding.authorityGenerationHash,
          snapshotId: binding.snapshotId,
          symbol: msftCtx.order.symbol,
          observedAt: binding.observedAt,
          expiresAt: binding.expiresAt,
        },
        retainedMsft,
      ),
    )
    const sortedMixed = [
      { status: JevCandidatePlanStatus.Requested as const, symbol: amdCtx.order.symbol, request: reqV2 },
      { status: JevCandidatePlanStatus.Requested as const, symbol: msftCtx.order.symbol, request: reqV1 },
    ].toSorted((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))
    const mixedBatch = prepareJevBatchPlan(binding, sortedMixed)
    expect(Result.isFailure(mixedBatch)).toBe(true)
    if (Result.isFailure(mixedBatch)) {
      const message = 'message' in mixedBatch.failure ? mixedBatch.failure.message : ''
      expect(message).toBe('Jev batch mixes Xenon question sets')
    }

    // P2 regression: V2 tape object using only enum literals shared with V1 MUST still be rejected by V59/V60.
    const overlappingV2Tape: XenonTapeContextV2 = {
      schemaVersion: XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION,
      thirtyToFifteenMinutePath: 'FLAT',
      fiveToOneMinutePath: 'UNAVAILABLE',
      latestOneMinuteMoveVsVolatility: 'FLAT',
      recentWindowRangeLocation: 'MIDDLE',
      fifteenMinuteVsPriorShareVolume: 'NORMAL',
      latestPrintVsQuote: 'INSIDE_SPREAD',
    }
    expect(
      Result.isFailure(
        buildV59XenonJevRequest({
          features: makeFeatures('P2_MID_SEMI', 'LONG', { tapeContext: overlappingV2Tape }),
          pngBase64: sampleXenonChart.dataBase64,
          pngHash: sampleXenonChart.pngHash,
          questionSet: 'v60',
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        buildV59XenonJevRequest({
          features: makeFeatures('P2_MID_SEMI', 'LONG', { tapeContext: overlappingV2Tape }),
          pngBase64: sampleXenonChart.dataBase64,
          pngHash: sampleXenonChart.pngHash,
          questionSet: 'v59',
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        buildV59XenonJevRequestCompact({
          features: makeFeatures('P2_MID_SEMI', 'LONG', { tapeContext: overlappingV2Tape }),
          pngBase64: sampleXenonChart.dataBase64,
          pngHash: sampleXenonChart.pngHash,
          questionSet: 'v60',
        }),
      ),
    ).toBe(true)
    const v1WithOverlappingV2Tape = structuredClone(retainedEntry.input) as unknown as {
      numericalState: { xenonCandidate: { featureInputs: { tapeContext: unknown } } }
    }
    v1WithOverlappingV2Tape.numericalState.xenonCandidate.featureInputs.tapeContext = overlappingV2Tape
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(v1WithOverlappingV2Tape as never))).toBe(true)

    // Evidence verifier rejects tampered V2 tapeContext under candidateJevProtocolV60TapeV2Document.
    const tamperedV2Tape = structuredClone(amdEntryInput.input) as unknown as {
      numericalState: { xenonCandidate: { featureInputs: { tapeContext: { fiveToOneMinutePath: string } } } }
    }
    tamperedV2Tape.numericalState.xenonCandidate.featureInputs.tapeContext.fiveToOneMinutePath = 'ADVERSE_PULLBACK'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tamperedV2Tape as never))).toBe(true)

    // Golden deployed hashes must remain bit-for-bit untouched.
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(candidateJevProtocolV60Identity.parameterHash).toBe(
      'dbb7269897ba243c71cb9e48aac47387448fcd952e89b1b8478a5d70affb43d4',
    )
    expect(candidateJevProtocolV60Identity.protocolHash).toBe(
      'bbf18055a5feab8c4529f7dd0a6eebeb5659e5cdc7c4bc67ec427bcb0d5933d9',
    )
    expect(v60TapeV2EquityPolicyHash).not.toBe(v60EquityPolicyHash)
    expect(candidateJevProtocolV60TapeV2Identity.equityPolicyHash).toBe(v60TapeV2EquityPolicyHash)
    expect(candidateJevProtocolV60TapeV2Identity.protocolHash).not.toBe(candidateJevProtocolV60Identity.protocolHash)
    expect(candidateJevProtocolV59Document.schemaVersion).toBe('bayn.jev.protocol.v59')
  })
})

describe('V60 tape context v2 source-snapshot and nanosecond ordering parity', () => {
  test('orders prints by 1ns timestamp deltas across builder and evidence verifier and rejects tampered ageMs', () => {
    const fixture = makeObservedEntryFixture({
      protocolDocument: candidateJevProtocolV60TapeV2Document,
    })
    const { verified } = fixture.owned
    const { context } = buildObservedCandidateRequest(verified, OBSERVED_ON_FLAGS, 'AMD')
    const baseQuote = verified.snapshot.latestQuotes['AMD']!
    const baseTrade = verified.snapshot.trades.find((trade) => trade.symbol === 'AMD')!
    const quoteEventMs = Date.parse(baseQuote.eventAt)
    const quoteEventIso = new Date(quoteEventMs).toISOString()
    const oneNsAfter = quoteEventIso.replace('Z', '000001Z')
    const oneNsBefore = new Date(quoteEventMs - 1).toISOString().replace('Z', '999999Z')

    const runWithTrade = (
      eventAt: string,
      price: number,
      freeze: boolean,
      reverseTrades: boolean,
      keepBaseTrade: boolean,
    ) => {
      const nextTrade = {
        ...baseTrade,
        eventAt,
        ingestedAt: eventAt,
        price,
        sourceOffset: '99999',
      }
      const otherTrades = verified.snapshot.trades.filter((t) => t.symbol !== 'AMD')
      const amdTrades = keepBaseTrade ? [nextTrade, baseTrade] : [nextTrade]
      const trades = reverseTrades ? [...otherTrades, ...amdTrades].toReversed() : [...amdTrades, ...otherTrades]
      const snapshot = {
        ...verified.snapshot,
        latestQuotes: {
          ...verified.snapshot.latestQuotes,
          AMD: { ...baseQuote, eventAt: quoteEventIso, ingestedAt: quoteEventIso },
        },
        trades,
      }
      if (freeze) freezeEvidence(snapshot)
      const entry = Result.getOrThrow(xenonV59RequestFromObservation({ ...verified, snapshot }, context))
      const prepared = Result.getOrThrow(prepareEntryInferenceInput(entry.input))
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(prepared.input))
      return { entry, prepared, built }
    }

    const afterAsk = runWithTrade(oneNsAfter, baseQuote.askPrice + 0.02, false, true, true)
    expect(afterAsk.built.context.featureInputs.tapeContext?.latestPrintVsQuote).toBe('PRINT_ABOVE_EARLIER_QUOTE')

    const afterAskFrozen = runWithTrade(oneNsAfter, baseQuote.askPrice + 0.02, true, false, true)
    expect(afterAskFrozen.built.context.featureInputs.tapeContext?.latestPrintVsQuote).toBe('PRINT_ABOVE_EARLIER_QUOTE')

    const afterBid = runWithTrade(oneNsAfter, baseQuote.bidPrice - 0.02, true, true, true)
    expect(afterBid.built.context.featureInputs.tapeContext?.latestPrintVsQuote).toBe('PRINT_BELOW_EARLIER_QUOTE')

    const beforeQuote = runWithTrade(oneNsBefore, baseQuote.askPrice + 0.02, true, true, false)
    expect(beforeQuote.built.context.featureInputs.tapeContext?.latestPrintVsQuote).toBe('QUOTE_BELOW_PRIOR_PRINT')

    // Tampering candidate.latestTrade.ageMs to invert print/quote order must fail closed.
    const tampered = structuredClone(afterAsk.entry.input) as unknown as {
      numericalState: { candidate: { quote: { ageMs: number }; latestTrade: { ageMs: number } } }
    }
    tampered.numericalState.candidate.latestTrade.ageMs = tampered.numericalState.candidate.quote.ageMs + 0.000001
    expect(Result.isFailure(prepareEntryInferenceInput(tampered as never))).toBe(true)
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(tampered as never))).toBe(true)
  })

  test('matches P5 source-cut filtering across extended capture, early close, missing T-20 bar, and poisoned bars', () => {
    const date = xenonTestSession.sessionDate
    const extendedEarlyClose = Result.getOrThrow(
      normalizeMarketCalendarResult(
        [{ date, session_open: '0400', session_close: '2000', open: '09:30', close: '13:00' }],
        {
          start: date,
          end: date,
        },
      ),
    )
    const t20Iso = xenonTestSession.at(145)
    const missingFixture = makeObservedEntryFixture({
      minute: 165,
      calendar: extendedEarlyClose,
      protocolDocument: candidateJevProtocolV60TapeV2Document,
      filterBars: (bar) => bar.symbol !== 'AMD' || bar.eventAt !== t20Iso,
    })
    const { entryInput, built } = buildObservedCandidateRequest(missingFixture.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const prepared = Result.getOrThrow(prepareEntryInferenceInput(entryInput.input))
    expect(Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(prepared.input)).jevRequestHash).toBe(
      built.jevRequestHash,
    )
    expect(built.context.featureInputs.tapeContext).toMatchObject({
      schemaVersion: XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION,
      thirtyToFifteenMinutePath: 'UNAVAILABLE',
      fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
      recentWindowRangeLocation: 'UNAVAILABLE',
      fiveToOneMinutePath: 'FAVORABLE_FOLLOW_THROUGH',
    })

    // Poisoned or out-of-session candidate bars on an otherwise full snapshot fail closed just like retained V60.
    const fullFixture = makeObservedEntryFixture({
      minute: 165,
      calendar: extendedEarlyClose,
      protocolDocument: candidateJevProtocolV60TapeV2Document,
    })
    const { verified } = fullFixture.owned
    const { context } = buildObservedCandidateRequest(verified, OBSERVED_ON_FLAGS, 'AMD')
    const sample = verified.snapshot.bars.find((b) => b.symbol === 'AMD' && b.eventAt === t20Iso)!
    const premarketBar = {
      ...sample,
      eventAt: xenonTestSession.at(-30),
      ingestedAt: xenonTestSession.at(-29),
      marketSession: 'pre' as const,
      sourceOffset: '900001',
    }
    const inProgressBar = {
      ...sample,
      eventAt: xenonTestSession.at(165),
      ingestedAt: verified.observedAt,
      final: false,
      sourceOffset: '900002',
    }
    // A premarket bar before the regular open is ignored cleanly; poisoned or in-progress bars fail closed.
    const premarketResult = Result.getOrThrow(
      xenonV59RequestFromObservation(
        { ...verified, snapshot: { ...verified.snapshot, bars: [premarketBar, ...verified.snapshot.bars] } },
        context,
      ),
    )
    expect(
      Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(premarketResult.input)).context.featureInputs.tapeContext,
    ).toMatchObject({
      schemaVersion: XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION,
      thirtyToFifteenMinutePath: 'FAVORABLE_FOLLOW_THROUGH',
      fiveToOneMinutePath: 'FAVORABLE_FOLLOW_THROUGH',
    })

    const rejectedSnapshots = [
      {
        label: 'wrong universeSymbolHash',
        snapshot: {
          ...verified.snapshot,
          bars: verified.snapshot.bars.map((b) =>
            b.symbol === 'AMD' && b.eventAt === t20Iso ? { ...b, universeSymbolHash: '0'.repeat(64) } : b,
          ),
        },
      },
      {
        label: 'future ingestedAt',
        snapshot: {
          ...verified.snapshot,
          bars: verified.snapshot.bars.map((b) =>
            b.symbol === 'AMD' && b.eventAt === t20Iso
              ? { ...b, ingestedAt: verified.observedAt.replace('Z', '000001Z') }
              : b,
          ),
        },
      },
      {
        label: 'in-progress bar',
        snapshot: { ...verified.snapshot, bars: [...verified.snapshot.bars, inProgressBar] },
      },
    ]
    for (const { label, snapshot } of rejectedSnapshots) {
      expect(Result.isFailure(xenonV59RequestFromObservation({ ...verified, snapshot }, context)), label).toBe(true)
    }
  })

  test('rejects mismatched IEX source fields directly in tapeContextV2ForCandidate and over-age rounding in tapeContextV2FromEvidence', () => {
    const source = {
      feed: 'iex' as const,
      delayClass: 'real_time_exchange_only' as const,
      universeId: 'universe-test',
      universeSymbolHash: 'a'.repeat(64),
    }
    const validIdentity = {
      provider: 'alpaca',
      feed: source.feed,
      delayClass: source.delayClass,
      universeId: source.universeId,
      universeSymbolHash: source.universeSymbolHash,
      marketSession: 'regular',
    }
    const baseBars = makeContiguousBars(30, (m) => {
      const open = 100 + (30 - m) * 0.02
      return { open, close: open + 0.02 }
    }).map((b) => ({ ...b, ...validIdentity }))
    const baseQuote = {
      symbol: 'AMD',
      bidPrice: 100.59,
      askPrice: 100.61,
      bidSize: 400,
      askSize: 400,
      eventAt: '2026-12-28T16:30:00.500Z',
      ingestedAt: '2026-12-28T16:30:00.550Z',
      ...validIdentity,
    }
    const baseTrade = {
      symbol: 'AMD',
      price: 100.6,
      size: 100,
      eventAt: '2026-12-28T16:30:00.500Z',
      ingestedAt: '2026-12-28T16:30:00.550Z',
      ...validIdentity,
    }
    const baseline = tapeContextV2ForCandidate(
      makeV2Input({ source, bars: baseBars, quote: baseQuote, latestTrade: baseTrade }),
    )
    expect(baseline.fiveToOneMinutePath).toBe('FAVORABLE_FOLLOW_THROUGH')
    expect(baseline.latestPrintVsQuote).toBe('INSIDE_SPREAD')

    for (const bad of [
      { universeSymbolHash: 'b'.repeat(64) },
      { delayClass: 'delayed_15m_consolidated' },
      { marketSession: 'pre' },
    ]) {
      const badBar = tapeContextV2ForCandidate(
        makeV2Input({
          source,
          bars: baseBars.map((b, i) => (i === baseBars.length - 1 ? { ...b, ...bad } : b)),
          quote: baseQuote,
          latestTrade: baseTrade,
        }),
      )
      expect(badBar.fiveToOneMinutePath).toBe('UNAVAILABLE')
      expect(badBar.latestPrintVsQuote).toBe('INSIDE_SPREAD')

      const badQuote = tapeContextV2ForCandidate(
        makeV2Input({ source, bars: baseBars, quote: { ...baseQuote, ...bad }, latestTrade: baseTrade }),
      )
      expect(badQuote.latestPrintVsQuote).toBe('UNAVAILABLE')

      const badTrade = tapeContextV2ForCandidate(
        makeV2Input({ source, bars: baseBars, quote: baseQuote, latestTrade: { ...baseTrade, ...bad } }),
      )
      expect(badTrade.latestPrintVsQuote).toBe('UNAVAILABLE')
    }

    // Sub-nanosecond over-age value must not round down to pass maximumQuoteAgeMs.
    const evidenceBars = baseBars.map((b, idx) => ({
      minuteBeforeWindowEnd: baseBars.length - idx,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
    }))
    const overAge = tapeContextV2FromEvidence({
      side: 'LONG',
      observedAt: OBSERVED_AT,
      sessionStartMs: Date.parse(SESSION_OPEN_AT),
      windowEndMs: WINDOW_END_MS,
      maximumQuoteAgeMs: 10_000,
      bars: evidenceBars,
      quote: { bid: 100.59, ask: 100.61, bidSize: 100, askSize: 100, ageMs: 10_000.0000004 },
      latestTrade: { price: 100.6, size: 100, ageMs: 500 },
    })
    expect(overAge.latestPrintVsQuote).toBe('UNAVAILABLE')
  })
})
