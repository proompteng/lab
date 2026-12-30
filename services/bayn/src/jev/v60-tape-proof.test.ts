import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { freezeEvidence } from '../immutable-evidence'
import { prepareJevRequest } from './contract'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60Identity,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
} from './protocol'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  V59_CHOICE_COMPANION_NOULS,
  V59_XENON_JEV_MODEL,
  V59_XENON_ORDER_TAGS,
  V59_XENON_QUESTION_NAMES,
  XENON_QUESTION_SET_VERSIONS,
  XENON_V60_EVIDENCE_MODES,
  XENON_V60_TAPE_V2_QUESTION_SET_SCHEMA_VERSION,
  buildV60TapeV2XenonQuestions,
  decodeV59JevResponse,
  lintV59XenonJevRequest,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicyHash,
  v60TapeV2XenonQuestionSetFingerprint,
  v60XenonJevPolicyHash,
  v60XenonQuestionSetFingerprint,
  type V59XenonJevRequest,
  type V59XenonQuestion,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonOrderTag,
  type XenonV60EvidenceMode,
} from './v59-xenon-jev-questions'
import { buildV59XenonJevRequestCompact } from './v59-xenon-prompt'
import { xenonV59RequestFromObservation } from './trading-signals'
import { observedMarketForCandidate } from './xenon-observed-market'
import {
  TAPE_CONTEXT_MAX_BYTES,
  TapeContextSchema,
  TapeContextV2Schema,
  XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION,
  isTapeContextV1,
  isTapeContextV2,
  tapeContextForCandidate,
  tapeContextV2ForCandidate,
  tapeContextV2FromEvidence,
  type TapeContextV2Bar,
  type TapeContextV2Input,
  type XenonTapeContext,
  type XenonTapeContextV2,
} from './xenon-tape-context'
import {
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  makeXenonFeatureInputs,
  sampleXenonChart,
  xenonTestSession,
} from './xenon-observed.test-support'
import { OBSERVED_ON_FLAGS } from './xenon-risk.test-support'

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

const sampleObservedMarket = observedMarketForCandidate({
  technical: undefined,
  symbol: 'NVDA',
  windowEndMs: 60_000,
  observedAtMs: 60_000,
  lastBarAtMs: 0,
  lastCloseMicros: 100_000_000n,
  hasMinuteGaps: true,
})

const buildSuccessorRequestCandidate = (
  tag: XenonOrderTag,
  side: XenonDirection,
  mode: XenonV60EvidenceMode,
  reverseChoice: boolean,
  tapeContext?: XenonTapeContextV2,
): V59XenonJevRequest => {
  const base = Result.getOrThrow(
    buildV59XenonJevRequestCompact({
      features: makeFeatures(
        tag,
        side,
        mode === 'CHART_WITH_OBSERVED_MARKET' ? { observedMarket: sampleObservedMarket } : {},
      ),
      pngBase64: sampleXenonChart.dataBase64,
      pngHash: sampleXenonChart.pngHash,
      questionSet: 'v60',
    }),
  ).request
  const candidate =
    mode === 'CHART_WITH_OBSERVED_MARKET'
      ? { ...base.state.candidate, tapeContext: tapeContext ?? makeV2Tape() }
      : { ...base.state.candidate }
  return {
    model: V59_XENON_JEV_MODEL,
    state: { ...base.state, candidate },
    questions: buildV60TapeV2XenonQuestions(side, mode, reverseChoice),
    assets: base.assets,
  } as unknown as V59XenonJevRequest
}

const makeObservedSnapshotTapePair = (
  verified: ReturnType<typeof makeObservedEntryFixture>['owned']['verified'],
  entryInput: ReturnType<typeof buildObservedCandidateRequest>['entryInput'],
  symbol: string,
  side: 'LONG' | 'SHORT',
  snapshotOverride?: ReturnType<typeof makeObservedEntryFixture>['owned']['verified']['snapshot'],
) => {
  const snapshot = snapshotOverride ?? verified.snapshot
  const sessionStartMs = Date.parse(snapshot.manifest.rangeStartAt)
  const windowEndMs = Date.parse(snapshot.manifest.rangeEndAt)
  const observedAt = snapshot.manifest.observedAt
  const bars = snapshot.bars.filter(
    (bar) =>
      bar.symbol === symbol &&
      bar.final &&
      bar.marketSession === 'regular' &&
      Date.parse(bar.eventAt) >= sessionStartMs &&
      Date.parse(bar.eventAt) < windowEndMs,
  )
  const latestTrade = snapshot.trades
    .filter((t) => t.symbol === symbol)
    .reduce<(typeof snapshot.trades)[number] | undefined>((best, cur) => {
      if (best === undefined) return cur
      const bestNs =
        BigInt(Date.parse(best.eventAt)) * 1_000_000n +
        BigInt(
          best.eventAt
            .match(/\.(\d+)Z$/)?.[1]
            ?.padEnd(9, '0')
            .slice(3) ?? '0',
        )
      const curNs =
        BigInt(Date.parse(cur.eventAt)) * 1_000_000n +
        BigInt(
          cur.eventAt
            .match(/\.(\d+)Z$/)?.[1]
            ?.padEnd(9, '0')
            .slice(3) ?? '0',
        )
      return curNs >= bestNs ? cur : best
    }, undefined)
  const candidateState = entryInput.input.numericalState['candidate'] as {
    readonly quote: {
      readonly bid: number
      readonly ask: number
      readonly bidSize: number
      readonly askSize: number
      readonly ageMs: number
    }
    readonly latestTrade: {
      readonly price: number
      readonly size: number
      readonly ageMs: number
    } | null
  }
  const fromSnapshot = tapeContextV2ForCandidate({
    symbol,
    side,
    observedAt,
    sessionOpenAt: snapshot.manifest.rangeStartAt,
    windowEndAt: snapshot.manifest.rangeEndAt,
    maximumQuoteAgeMs: snapshot.manifest.maximumQuoteAgeMs,
    source: snapshot.manifest,
    bars,
    quote: snapshot.latestQuotes[symbol],
    latestTrade,
  })
  const fromEvidence = tapeContextV2FromEvidence({
    side,
    observedAt,
    sessionStartMs,
    windowEndMs,
    maximumQuoteAgeMs: snapshot.manifest.maximumQuoteAgeMs,
    bars: entryInput.input.chartSource.bars,
    quote: candidateState.quote,
    latestTrade: candidateState.latestTrade,
  })
  return { fromSnapshot, fromEvidence }
}

describe('V60 tape context v2 semantic proof (minimal successor patch)', () => {
  test('eliminates nested open-to-close gap inversion for LONG and mirrored SHORT', () => {
    const risingWithGapUpRedBar = makeContiguousBars(5, (m) => {
      if (m === 5) return { open: 100.0, close: 100.1 }
      if (m === 4) return { open: 100.1, close: 100.2 }
      if (m === 3) return { open: 100.2, close: 100.3 }
      if (m === 2) return { open: 100.3, close: 100.4 }
      return { open: 100.46, high: 100.47, low: 100.44, close: 100.45 }
    })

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
    expect(tapeContextV2ForCandidate(makeV2Input({ bars: missingMid5m }))).toMatchObject({
      thirtyToFifteenMinutePath: 'UNAVAILABLE',
      fiveToOneMinutePath: 'UNAVAILABLE',
      latestOneMinuteMoveVsVolatility: 'UNAVAILABLE',
      recentWindowRangeLocation: 'UNAVAILABLE',
      fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
    })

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

    const onlyOnePair = [
      makeBar(5, { open: 100.0, close: 100.0 }),
      makeBar(3, { open: 100.0, close: 100.1 }),
      makeBar(2, { open: 100.1, close: 100.1 }),
      makeBar(1, { open: 100.1, close: 100.2 }),
    ]
    expect(tapeContextV2ForCandidate(makeV2Input({ bars: onlyOnePair })).latestOneMinuteMoveVsVolatility).toBe(
      'UNAVAILABLE',
    )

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

    const baseBars = makeContiguousBars(10, (m) => ({ open: 100 + (10 - m) * 0.02, close: 100.02 + (10 - m) * 0.02 }))
    const corruptCases: TapeContextV2Bar[][] = [
      [...baseBars, makeBar(2, { open: 100, close: 100.1 })],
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

    const invalidInputs: Partial<TapeContextV2Input>[] = [
      {
        quote: {
          symbol: 'AMD',
          bidPrice: 100,
          askPrice: 100.02,
          bidSize: 100,
          askSize: 100,
          eventAt: '2026-12-28T16:29:50.999999Z',
        },
      },
      {
        latestTrade: {
          symbol: 'AMD',
          price: 100.01,
          size: 100,
          eventAt: '2026-12-28T16:30:01.000001Z',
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
          ingestedAt: '2026-12-28T16:30:01.000001Z',
        },
      },
      { latestTrade: { symbol: 'AMD', price: 100.01, size: 0, eventAt: '2026-12-28T16:30:00.500Z' } },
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

  test('validates successor question wording, Choice invariance, jaggedness lint, byte budgets, and legend compatibility', () => {
    expect(XENON_V60_TAPE_V2_QUESTION_SET_SCHEMA_VERSION).toBe('bayn.xenon-jev-v60-tape-v2-questions.v1')
    expect(v60TapeV2XenonQuestionSetFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(v60TapeV2XenonQuestionSetFingerprint).not.toBe(v60XenonQuestionSetFingerprint)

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
          const forward = buildSuccessorRequestCandidate(tag, side, mode, false)
          const reversed = buildSuccessorRequestCandidate(tag, side, mode, true)

          expect(Object.keys(forward.questions).sort()).toEqual(Object.values(V59_XENON_QUESTION_NAMES).sort())
          expect(lintV59XenonJevRequest(forward)).toEqual([])
          expect(lintV59XenonJevRequest(reversed)).toEqual([])

          const types = Object.values(forward.questions).map((q) => q.type)
          expect(types.filter((t) => t === 'noul')).toHaveLength(7)
          expect(types.filter((t) => t === 'choice')).toHaveLength(2)
          expect(types.filter((t) => t === 'score')).toHaveLength(3)
          for (const [choiceName, companionName] of Object.entries(V59_CHOICE_COMPANION_NOULS)) {
            expect(forward.questions[choiceName]?.type).toBe('choice')
            expect(forward.questions[companionName]?.type).toBe('noul')
          }
          expect(Buffer.byteLength(JSON.stringify(forward.state), 'utf8')).toBeLessThan(4_096)

          const forwardPrepared = Result.getOrThrow(prepareJevRequest(forward))
          const reversedPrepared = Result.getOrThrow(prepareJevRequest(reversed))
          expect(reversedPrepared.requestHash).toBe(forwardPrepared.requestHash)
          expect(JSON.stringify(reversed)).not.toBe(JSON.stringify(forward))

          const response = makeV59Response(forward)
          expect(Result.isSuccess(decodeV59JevResponse(forward, response))).toBe(true)

          for (const text of collectQuestionStrings(forward.questions)) {
            expect(/[0-9]/.test(text)).toBe(false)
          }
        }
      }
    }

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
        const req = buildSuccessorRequestCandidate('P2_MID_SEMI', 'LONG', 'CHART_WITH_OBSERVED_MARKET', false, tape)
        expect(lintV59XenonJevRequest(req)).toEqual([])
      }
    }
  })

  test('enforces strict mutually exclusive V1/V2 tape guards and preserves deployed V59/V60 hashes', () => {
    const v1Sample: XenonTapeContext = {
      thirtyToFifteenMinutePath: 'FLAT',
      fiveToOneMinutePath: 'UNAVAILABLE',
      latestOneMinuteMoveVsVolatility: 'FLAT',
      recentWindowRangeLocation: 'MIDDLE',
      fifteenMinuteVsPriorShareVolume: 'NORMAL',
      latestPrintVsQuote: 'INSIDE_SPREAD',
    }
    const overlappingV2Tape: XenonTapeContextV2 = {
      schemaVersion: XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION,
      thirtyToFifteenMinutePath: 'FLAT',
      fiveToOneMinutePath: 'UNAVAILABLE',
      latestOneMinuteMoveVsVolatility: 'FLAT',
      recentWindowRangeLocation: 'MIDDLE',
      fifteenMinuteVsPriorShareVolume: 'NORMAL',
      latestPrintVsQuote: 'INSIDE_SPREAD',
    }
    expect(isTapeContextV1(v1Sample)).toBe(true)
    expect(isTapeContextV2(v1Sample)).toBe(false)
    expect(isTapeContextV1(overlappingV2Tape)).toBe(false)
    expect(isTapeContextV2(overlappingV2Tape)).toBe(true)
    expect(Object.keys(TapeContextSchema.fields)).not.toContain('schemaVersion')

    expect(XENON_QUESTION_SET_VERSIONS).toEqual(['v59', 'v60'])
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60XenonQuestionSetFingerprint).toBe('5bc05bbb89840644f1724672ce92c5fcf1ff0a63743c399882053088c803bebe')
    expect(v60XenonJevPolicyHash).toBe('e9531337d1d3234d68aa2936447f96fa9e4eaf339409f8192f93d48dd3e26c8b')
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(candidateJevProtocolV60Identity.parameterHash).toBe(
      'dbb7269897ba243c71cb9e48aac47387448fcd952e89b1b8478a5d70affb43d4',
    )
    expect(candidateJevProtocolV60Identity.protocolHash).toBe(
      'bbf18055a5feab8c4529f7dd0a6eebeb5659e5cdc7c4bc67ec427bcb0d5933d9',
    )
    expect(candidateJevProtocolV59Document.schemaVersion).toBe('bayn.jev.protocol.v59')
  })
})

describe('V60 tape context v2 source-snapshot and nanosecond ordering parity', () => {
  test('matches tapeContextV2ForCandidate and tapeContextV2FromEvidence on real V60 LONG and SHORT cuts', () => {
    const uptrend = makeObservedEntryFixture({
      protocolDocument: candidateJevProtocolV60Document,
      retFor: (symbol) =>
        symbol === 'AMD' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? -80 : 15,
    })
    const { entryInput: longInput } = buildObservedCandidateRequest(uptrend.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const longPair = makeObservedSnapshotTapePair(uptrend.owned.verified, longInput, 'AMD', 'LONG')
    expect(longPair.fromSnapshot).toEqual(longPair.fromEvidence)
    expect(longPair.fromSnapshot.schemaVersion).toBe(XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION)
    expect(longPair.fromSnapshot.fiveToOneMinutePath).toBe('FAVORABLE_FOLLOW_THROUGH')

    const downtrend = makeObservedEntryFixture({
      protocolDocument: candidateJevProtocolV60Document,
      retFor: (symbol) =>
        symbol === 'AMD' ? -95 : symbol === 'MSFT' ? -85 : symbol === 'QQQ' ? -35 : symbol === 'NVDA' ? -2 : -15,
    })
    const { entryInput: shortInput } = buildObservedCandidateRequest(downtrend.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const shortPair = makeObservedSnapshotTapePair(downtrend.owned.verified, shortInput, 'AMD', 'SHORT')
    expect(shortPair.fromSnapshot).toEqual(shortPair.fromEvidence)
    expect(shortPair.fromSnapshot.fiveToOneMinutePath).toBe('FAVORABLE_FOLLOW_THROUGH')
  })

  test('orders prints by 1ns timestamp deltas across snapshot and evidence verifier and detects tampered ageMs', () => {
    const fixture = makeObservedEntryFixture({ protocolDocument: candidateJevProtocolV60Document })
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
      return {
        entry,
        ...makeObservedSnapshotTapePair(verified, entry, 'AMD', 'LONG', snapshot),
      }
    }

    const afterAsk = runWithTrade(oneNsAfter, baseQuote.askPrice + 0.02, false, true, true)
    expect(afterAsk.fromSnapshot.latestPrintVsQuote).toBe('PRINT_ABOVE_EARLIER_QUOTE')
    expect(afterAsk.fromEvidence).toEqual(afterAsk.fromSnapshot)

    const afterAskFrozen = runWithTrade(oneNsAfter, baseQuote.askPrice + 0.02, true, false, true)
    expect(afterAskFrozen.fromSnapshot.latestPrintVsQuote).toBe('PRINT_ABOVE_EARLIER_QUOTE')
    expect(afterAskFrozen.fromEvidence).toEqual(afterAskFrozen.fromSnapshot)

    const afterBid = runWithTrade(oneNsAfter, baseQuote.bidPrice - 0.02, true, true, true)
    expect(afterBid.fromSnapshot.latestPrintVsQuote).toBe('PRINT_BELOW_EARLIER_QUOTE')
    expect(afterBid.fromEvidence).toEqual(afterBid.fromSnapshot)

    const beforeQuote = runWithTrade(oneNsBefore, baseQuote.askPrice + 0.02, true, true, false)
    expect(beforeQuote.fromSnapshot.latestPrintVsQuote).toBe('QUOTE_BELOW_PRIOR_PRINT')
    expect(beforeQuote.fromEvidence).toEqual(beforeQuote.fromSnapshot)

    // Inverting trade ageMs causes evidence recomputation to diverge from snapshot output.
    const candidateState = afterAsk.entry.input.numericalState['candidate'] as {
      readonly quote: {
        readonly bid: number
        readonly ask: number
        readonly bidSize: number
        readonly askSize: number
        readonly ageMs: number
      }
      readonly latestTrade: { readonly price: number; readonly size: number; readonly ageMs: number }
    }
    const tamperedEvidence = tapeContextV2FromEvidence({
      side: 'LONG',
      observedAt: afterAsk.entry.input.numericalState['session']
        ? (afterAsk.entry.input.numericalState['session'] as { readonly observedAt: string }).observedAt
        : verified.observedAt,
      sessionStartMs: Date.parse(verified.snapshot.manifest.rangeStartAt),
      windowEndMs: Date.parse(verified.snapshot.manifest.rangeEndAt),
      maximumQuoteAgeMs: verified.snapshot.manifest.maximumQuoteAgeMs,
      bars: afterAsk.entry.input.chartSource.bars,
      quote: candidateState.quote,
      latestTrade: { ...candidateState.latestTrade, ageMs: candidateState.quote.ageMs + 0.000001 },
    })
    expect(tamperedEvidence.latestPrintVsQuote).toBe('QUOTE_BELOW_PRIOR_PRINT')
    expect(tamperedEvidence).not.toEqual(afterAsk.fromSnapshot)
  })

  test('matches P5 source-cut filtering across extended capture, early close, and missing T-20 bar', () => {
    const date = xenonTestSession.sessionDate
    const extendedEarlyClose = Result.getOrThrow(
      normalizeMarketCalendarResult(
        [{ date, session_open: '0400', session_close: '2000', open: '09:30', close: '13:00' }],
        { start: date, end: date },
      ),
    )
    const t20Iso = xenonTestSession.at(145)
    const missingFixture = makeObservedEntryFixture({
      minute: 165,
      calendar: extendedEarlyClose,
      protocolDocument: candidateJevProtocolV60Document,
      filterBars: (bar) => bar.symbol !== 'AMD' || bar.eventAt !== t20Iso,
    })
    const { entryInput } = buildObservedCandidateRequest(missingFixture.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const pair = makeObservedSnapshotTapePair(missingFixture.owned.verified, entryInput, 'AMD', 'LONG')
    expect(pair.fromSnapshot).toEqual(pair.fromEvidence)
    expect(pair.fromSnapshot).toMatchObject({
      schemaVersion: XENON_TAPE_CONTEXT_V2_SCHEMA_VERSION,
      thirtyToFifteenMinutePath: 'UNAVAILABLE',
      fifteenMinuteVsPriorShareVolume: 'UNAVAILABLE',
      recentWindowRangeLocation: 'UNAVAILABLE',
      fiveToOneMinutePath: 'FAVORABLE_FOLLOW_THROUGH',
    })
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
