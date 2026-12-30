import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { TechnicalMarketValuesSchema } from '../market-data/features/technical-contract'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import {
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
} from './protocol'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  V59_XENON_ORDER_TAGS,
  V59_XENON_QUESTION_NAMES,
  V60_ORDER_FLOW_OBSERVED_MARKET_FIELD_OWNER,
  V60_ORDER_FLOW_OBSERVED_MARKET_QUESTION_NAMES,
  buildV59XenonJevRequest,
  buildV60OrderFlowXenonQuestions,
  buildV60XenonQuestions,
  decodeV59JevResponse,
  evaluateV59XenonJevFilter,
  lintV59XenonJevRequest,
  reverseV59ChoiceOptions,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicyHash,
  v60OrderFlowXenonJevPolicyHash,
  v60OrderFlowXenonQuestionSetFingerprint,
  v60XenonJevPolicyHash,
  v60XenonQuestionSetFingerprint,
  type V59XenonQuestion,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonOrderTag,
} from './v59-xenon-jev-questions'
import { buildV59XenonJevRequestCompact } from './v59-xenon-prompt'
import { ObservedMarketSchema, observedMarketForCandidate, type ObservedMarket } from './xenon-observed-market'
import { UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW } from './xenon-tape-context'

const sampleBars: VisualBar[] = Array.from({ length: 30 }, (_, i) => {
  const open = 100 + i * 0.12
  const close = open + (i % 3 === 0 ? -0.1 : 0.2)
  return {
    minuteBeforeWindowEnd: 30 - i,
    open,
    high: Math.max(open, close) + 0.15,
    low: Math.min(open, close) - 0.15,
    close,
    volume: 15_000 + i * 500,
  }
})

const latestClose = sampleBars.at(-1)!.close
const renderedChart = Result.getOrThrow(
  renderXenonCandidateChart(sampleBars, {
    referencePrice: latestClose,
    direction: 'LONG',
    stopPrice: latestClose * 0.985,
    stopBps: 150,
    lookbackStartIndex: 18,
    lookbackEndIndex: 29,
  }),
)

const baseObserved: ObservedMarket = {
  ...observedMarketForCandidate({
    technical: undefined,
    symbol: 'SMH',
    windowEndMs: 60_000,
    observedAtMs: 60_000,
    lastBarAtMs: 0,
    lastCloseMicros: 250_000_000n,
    hasMinuteGaps: false,
  }),
  minuteBars: 'COMPLETE',
  technicalAvailability: 'COMPLETE',
  closeVsFastEma: 'ABOVE',
  closeVsSlowEma: 'ABOVE',
  fastVsSlowEma: 'ABOVE',
  macdLevel: 'POSITIVE',
  macdVsSignal: 'ABOVE',
  macdHistogram: 'POSITIVE',
  rsiRegime: 'FIRM',
  closeVsBollingerBands: 'UPPER_HALF',
  bollingerBandwidth: 'NORMAL',
  closeVsFiveMinuteVwap: 'ABOVE',
  closeVsSessionVwap: 'ABOVE',
  fiveMinuteVsSessionVwap: 'SLIGHTLY_ABOVE',
  closeVsFiveMinuteWeightedClose: 'SLIGHTLY_ABOVE',
  closeVsSessionWeightedClose: 'ABOVE',
  realizedVolatility: 'MODERATE',
  recentFiveMinuteReturn: 'UP',
  lookbackReturn: 'UP',
  lookbackPathEfficiency: 'ORDERLY',
  sessionRangeLocation: 'UPPER_THIRD',
  observedSpread: 'TIGHT',
  executionSideDepth: 'DEEP',
  quoteDepthBalance: 'BID_LEAN',
  quoteVsLastClose: 'SLIGHTLY_ABOVE',
  fiveMinuteVsEarlierTodayShareVolume: 'ELEVATED',
  sessionVsHistoricalDollarVolume: 'NORMAL',
}

const makeFeatures = (
  tag: XenonOrderTag = 'P2_MID_SEMI',
  side: XenonDirection = 'LONG',
  observedMarket?: ObservedMarket,
): XenonFeatureInputs => ({
  symbol: tag.endsWith('_ETF') ? 'QQQ' : 'SMH',
  tag,
  side,
  rawSignalValue: tag.startsWith('F1_') || tag.startsWith('P2_') ? 28 : 0.62,
  atr10Bps: 240,
  volScale: 1,
  dvol10Usd: 2_000_000_000,
  tobUsd: 45_000,
  spreadBps: 1.1,
  wideRecovered: false,
  stopBps: tag.startsWith('F3_W1A_') ? 300 : 150,
  tapeContext: UNAVAILABLE_TAPE_CONTEXT_WITH_ORDER_FLOW,
  ...(observedMarket === undefined ? {} : { observedMarket }),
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

const names = V59_XENON_QUESTION_NAMES
const OBSERVED_PATH = '`candidate.observedMarket`'

describe('V60 order-flow technical evidence grounding', () => {
  test('grounds all 14 technical values and 27 observedMarket fields on non-overlapping axes', () => {
    const technicalKeys = Object.keys(TechnicalMarketValuesSchema.fields)
    const observedKeys = Object.keys(ObservedMarketSchema.fields)
    expect(technicalKeys.length).toBe(14)
    expect(observedKeys.length).toBe(27)
    expect(Object.keys(V60_ORDER_FLOW_OBSERVED_MARKET_FIELD_OWNER).sort()).toEqual(observedKeys.toSorted())
    expect(V60_ORDER_FLOW_OBSERVED_MARKET_QUESTION_NAMES.length).toBe(7)
    expect(new Set(V60_ORDER_FLOW_OBSERVED_MARKET_QUESTION_NAMES).size).toBe(7)

    // Verify all 14 technical indicator inputs are accounted for in the 27-field ownership map.
    const expectedOwners: Record<string, string> = {
      minuteBars: names.brokenTape,
      technicalAvailability: names.brokenTape,
      closeVsFastEma: names.favorableExcursion,
      closeVsSlowEma: names.favorableExcursion,
      fastVsSlowEma: names.favorableExcursion,
      macdLevel: names.favorableExcursion,
      macdVsSignal: names.favorableExcursion,
      macdHistogram: names.favorableExcursion,
      closeVsFiveMinuteWeightedClose: names.favorableExcursion,
      closeVsSessionWeightedClose: names.favorableExcursion,
      closeVsFiveMinuteVwap: names.vwapPosture,
      closeVsSessionVwap: names.vwapPosture,
      fiveMinuteVsSessionVwap: names.vwapPosture,
      rsiRegime: names.exhaustionChase,
      closeVsBollingerBands: names.exhaustionChase,
      sessionRangeLocation: names.exhaustionChase,
      bollingerBandwidth: names.tapeRegime,
      realizedVolatility: names.tapeRegime,
      lookbackPathEfficiency: names.tapeRegime,
      recentFiveMinuteReturn: names.catalystConfirmed,
      lookbackReturn: names.catalystConfirmed,
      quoteVsLastClose: names.catalystConfirmed,
      observedSpread: names.tapeQuality,
      executionSideDepth: names.tapeQuality,
      quoteDepthBalance: names.tapeQuality,
      fiveMinuteVsEarlierTodayShareVolume: names.tapeQuality,
      sessionVsHistoricalDollarVolume: names.tapeQuality,
    }
    expect(V60_ORDER_FLOW_OBSERVED_MARKET_FIELD_OWNER).toEqual(
      expectedOwners as typeof V60_ORDER_FLOW_OBSERVED_MARKET_FIELD_OWNER,
    )

    for (const side of ['LONG', 'SHORT'] as const) {
      const questions = buildV60OrderFlowXenonQuestions(side, 'CHART_WITH_OBSERVED_MARKET')

      // Owning questions MUST inspect candidate.observedMarket and cue their specific domain evidence.
      expect(questions[names.tapeRegime]?.instructions.inspect).toContain(OBSERVED_PATH)
      expect(questions[names.tapeRegime]?.instructions.focus).toMatch(/band width/i)
      expect(questions[names.tapeRegime]?.instructions.focus).toMatch(/realized volatility/i)
      expect(questions[names.tapeRegime]?.instructions.focus).toMatch(/path efficiency/i)

      expect(questions[names.vwapPosture]?.instructions.inspect).toContain(OBSERVED_PATH)
      expect(questions[names.vwapPosture]?.instructions.focus).toMatch(/short-window VWAP/i)
      expect(questions[names.vwapPosture]?.instructions.focus).toMatch(/session VWAP/i)

      expect(questions[names.catalystConfirmed]?.instructions.inspect).toContain(OBSERVED_PATH)
      expect(questions[names.catalystConfirmed]?.instructions.focus).toMatch(/recent return/i)
      expect(questions[names.catalystConfirmed]?.instructions.focus).toMatch(/lookback return/i)
      expect(questions[names.catalystConfirmed]?.instructions.focus).toMatch(/quote relative to close/i)

      expect(questions[names.favorableExcursion]?.instructions.inspect).toContain(OBSERVED_PATH)
      expect(questions[names.favorableExcursion]?.instructions.focus).toMatch(/moving averages/i)
      expect(questions[names.favorableExcursion]?.instructions.focus).toMatch(/MACD/i)
      expect(questions[names.favorableExcursion]?.instructions.focus).toMatch(/weighted closes/i)
      // Must NOT duplicate VWAP, RSI, or Bollinger band votes belonging to sibling questions.
      expect(questions[names.favorableExcursion]?.instructions.focus).not.toMatch(/VWAP|RSI|price bands/i)

      expect(questions[names.exhaustionChase]?.instructions.inspect).toContain(OBSERVED_PATH)
      expect(questions[names.exhaustionChase]?.instructions.focus).toMatch(/RSI stretch/i)
      expect(questions[names.exhaustionChase]?.instructions.focus).toMatch(/Bollinger band position/i)
      expect(questions[names.exhaustionChase]?.instructions.focus).toMatch(/session range extreme/i)

      expect(questions[names.brokenTape]?.instructions.inspect).toContain(OBSERVED_PATH)
      expect(questions[names.brokenTape]?.instructions.focus).toMatch(/minute bar coverage/i)
      expect(questions[names.brokenTape]?.instructions.focus).toMatch(/partial/i)

      expect(questions[names.tapeQuality]?.instructions.inspect).toContain(OBSERVED_PATH)
      expect(questions[names.tapeQuality]?.instructions.focus).toMatch(/recent share volume/i)
      expect(questions[names.tapeQuality]?.instructions.focus).toMatch(/session dollar volume/i)
      expect(questions[names.tapeQuality]?.instructions.focus).toMatch(/quote depth balance/i)
      expect(questions[names.tapeQuality]?.instructions.focus).toContain('sampled venue order flow as partial context')
      expect(questions[names.tapeQuality]?.instructions.focus).toContain('treating missing flow as unknown')
      expect(questions[names.tapeQuality]?.instructions.focus).toContain('print placement as descriptive')

      // Non-owning questions MUST NOT reference candidate.observedMarket.
      for (const nonOwner of [
        names.chartIdentifiable,
        names.vwapIdentifiable,
        names.adverseReversal,
        names.directionalConviction,
        names.corridorClarity,
      ]) {
        const joined = JSON.stringify(questions[nonOwner])
        expect(joined).not.toContain('candidate.observedMarket')
      }
    }
  })

  test('passes jaggedness lint, compact parity, and choice reversal with zero raw field keys or digits', () => {
    const bannedPatterns = [
      /likely to touch/i,
      /how liquid/i,
      /tape readability/i,
      /\bpredict\b/i,
      /\bforecast\b/i,
      /[0-9]/,
    ]
    const observedFieldKeys = Object.keys(ObservedMarketSchema.fields)

    for (const tag of V59_XENON_ORDER_TAGS) {
      for (const side of ['LONG', 'SHORT'] as const) {
        for (const observedMarket of [undefined, baseObserved] as const) {
          const features = makeFeatures(tag, side, observedMarket)
          const built = Result.getOrThrow(
            buildV59XenonJevRequest({
              features,
              pngBase64: renderedChart.dataBase64,
              pngHash: renderedChart.pngHash,
              questionSet: 'v60_order_flow',
            }),
          )
          const compact = Result.getOrThrow(
            buildV59XenonJevRequestCompact({
              features,
              pngBase64: renderedChart.dataBase64,
              pngHash: renderedChart.pngHash,
              questionSet: 'v60_order_flow',
            }),
          )
          expect(compact.request).toEqual(built.request)
          expect(compact.requestHash).toBe(built.requestHash)
          expect(built.questionCount).toBe(12)
          expect(lintV59XenonJevRequest(built.request)).toEqual([])
          expect(Buffer.byteLength(JSON.stringify(built.request.state), 'utf8')).toBeLessThanOrEqual(4_096)
          expect(Buffer.byteLength(JSON.stringify(built.request), 'utf8')).toBeLessThanOrEqual(128_000)

          const texts = collectQuestionStrings(built.request.questions)
          for (const text of texts) {
            for (const pattern of bannedPatterns) expect(pattern.test(text)).toBe(false)
            for (const fieldKey of observedFieldKeys) expect(text).not.toContain(fieldKey)
          }

          const reversed = Result.getOrThrow(reverseV59ChoiceOptions(built.request))
          expect(lintV59XenonJevRequest(reversed.request)).toEqual([])
          expect(reversed.requestHash).toBe(built.requestHash)
          expect(reversed.wireOrderHash).not.toBe(built.wireOrderHash)
        }
      }
    }
  })

  test('supports Dec 29 partial-readiness snapshots honestly without fake completeness', () => {
    // Mirrors Dec 29 PAPER archive states: 14/14 ready, pre-60-bar RV warming, SMH 5/14 ready, SMH/QQQ 2/14 ready, missing.
    const pre60Bars: ObservedMarket = {
      ...baseObserved,
      technicalAvailability: 'PARTIAL_WARMING',
      realizedVolatility: 'WARMING',
    }
    const smh1532FiveReady: ObservedMarket = {
      ...baseObserved,
      minuteBars: 'GAPS',
      technicalAvailability: 'PARTIAL_GAPS',
      closeVsFastEma: 'GAP',
      closeVsSlowEma: 'GAP',
      fastVsSlowEma: 'GAP',
      macdLevel: 'GAP',
      macdVsSignal: 'GAP',
      macdHistogram: 'GAP',
      rsiRegime: 'GAP',
      closeVsBollingerBands: 'GAP',
      bollingerBandwidth: 'GAP',
      closeVsSessionVwap: 'GAP',
      fiveMinuteVsSessionVwap: 'GAP',
      closeVsSessionWeightedClose: 'GAP',
      realizedVolatility: 'WARMING',
      lookbackPathEfficiency: 'GAP',
    }
    const smhQqq1803TwoReady: ObservedMarket = {
      ...smh1532FiveReady,
      closeVsFiveMinuteVwap: 'SOURCE_MISSING',
      closeVsFiveMinuteWeightedClose: 'WARMING',
    }
    const allMissing: ObservedMarket = observedMarketForCandidate({
      technical: undefined,
      symbol: 'SMH',
      windowEndMs: 60_000,
      observedAtMs: 60_000,
      lastBarAtMs: 0,
      lastCloseMicros: 250_000_000n,
      hasMinuteGaps: true,
    })

    const hashes = new Set<string>()
    for (const observed of [baseObserved, pre60Bars, smh1532FiveReady, smhQqq1803TwoReady, allMissing]) {
      const built = Result.getOrThrow(
        buildV59XenonJevRequest({
          features: makeFeatures('P2_MID_SEMI', 'LONG', observed),
          pngBase64: renderedChart.dataBase64,
          pngHash: renderedChart.pngHash,
          questionSet: 'v60_order_flow',
        }),
      )
      expect(lintV59XenonJevRequest(built.request)).toEqual([])
      hashes.add(built.requestHash)
    }
    expect(hashes.size).toBe(5)
  })

  test('linter rejects missing inspect paths, ungrounded v60_order_flow owners, and non-owner overlap', () => {
    const built = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG', baseObserved),
        pngBase64: renderedChart.dataBase64,
        pngHash: renderedChart.pngHash,
        questionSet: 'v60_order_flow',
      }),
    )

    // Missing path in inspect array when question/focus cites it.
    const favQ = built.request.questions[names.favorableExcursion]!
    const missingInspect = {
      ...built.request,
      questions: {
        ...built.request.questions,
        [names.favorableExcursion]: {
          ...favQ,
          instructions: {
            ...favQ.instructions,
            inspect: ['`chart`'],
          },
        },
      },
    }
    expect(
      lintV59XenonJevRequest(missingInspect).some(
        (issue) => issue.code === 'inspect_path' && issue.path === `$.questions.${names.favorableExcursion}`,
      ),
    ).toBe(true)

    // Ungrounded v60_order_flow owner (dropped observedMarket from tapeRegime).
    const regimeQ = built.request.questions[names.tapeRegime]!
    const ungroundedOwner = {
      ...built.request,
      questions: {
        ...built.request.questions,
        [names.tapeRegime]: {
          ...regimeQ,
          instructions: {
            question: 'Which tape regime best fits the latest completed candles in `chart`?',
            inspect: ['`chart`'],
          },
        },
      },
    }
    expect(
      lintV59XenonJevRequest(ungroundedOwner).some(
        (issue) => issue.code === 'observed_market_grounding' && issue.path === `$.questions.${names.tapeRegime}`,
      ),
    ).toBe(true)

    // Non-owner overlap (corridorClarity referencing candidate.observedMarket).
    const corridorQ = built.request.questions[names.corridorClarity]!
    const overlappingNonOwner = {
      ...built.request,
      questions: {
        ...built.request.questions,
        [names.corridorClarity]: {
          ...corridorQ,
          instructions: {
            ...corridorQ.instructions,
            inspect: ['`chart`', OBSERVED_PATH],
            focus: `Check ${OBSERVED_PATH} for extra votes.`,
          },
        },
      },
    }
    expect(
      lintV59XenonJevRequest(overlappingNonOwner).some(
        (issue) => issue.code === 'observed_market_overlap' && issue.path === `$.questions.${names.corridorClarity}`,
      ),
    ).toBe(true)

    // Dangling state path when candidate.observedMarket is deleted.
    const missingState = structuredClone(built.request)
    Reflect.deleteProperty(missingState.state.candidate, 'observedMarket')
    expect(
      lintV59XenonJevRequest(missingState).some(
        (issue) => issue.code === 'state_path' && issue.path === `$.questions.${names.tapeRegime}`,
      ),
    ).toBe(true)
  })

  test('enforces adverse filter vetoes and strict cross-version protocol isolation', () => {
    const req = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG', {
          ...baseObserved,
          rsiRegime: 'EXTREME_OVERBOUGHT',
          closeVsBollingerBands: 'FAR_ABOVE_UPPER',
          sessionRangeLocation: 'AT_HIGH',
        }),
        pngBase64: renderedChart.dataBase64,
        pngHash: renderedChart.pngHash,
        questionSet: 'v60_order_flow',
      }),
    ).request

    const exhaustedResp = makeV59Response(req, { exhaustionChase: 0.85 })
    expect(Result.isSuccess(decodeV59JevResponse(req, exhaustedResp))).toBe(true)
    const exhaustedDecision = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      request: req,
      rawResponse: exhaustedResp,
      symbol: 'SMH',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(exhaustedDecision.admitted).toBe(false)
    expect(exhaustedDecision.rejectionReason).toBe('RED_FLAG_VETO')

    const brokenResp = makeV59Response(req, { brokenTape: 0.85 })
    const brokenDecision = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      request: req,
      rawResponse: brokenResp,
      symbol: 'SMH',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(brokenDecision.admitted).toBe(false)
    expect(brokenDecision.rejectionReason).toBe('RED_FLAG_VETO')

    const unsupportedResp = makeV59Response(req, { catalyst: 0.2 })
    const unsupportedDecision = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      request: req,
      rawResponse: unsupportedResp,
      symbol: 'SMH',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(unsupportedDecision.admitted).toBe(false)
    expect(unsupportedDecision.rejectionReason).toBe('THESIS_UNSUPPORTED')

    const baseResp = makeV59Response(req)
    const adverseVwapResp = {
      ...baseResp,
      answers: {
        ...baseResp.answers,
        [names.vwapPosture]: {
          type: 'choice' as const,
          choice: 'aligned_adverse',
          confidence: 0.85,
          probabilities: {
            aligned_favorable: 0.05,
            aligned_adverse: 0.72,
            pinned_neutral: 0.13,
            slicing_whipsaw: 0.1,
          },
        },
      },
    }
    const adverseVwapDecision = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      request: req,
      rawResponse: adverseVwapResp,
      symbol: 'SMH',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(adverseVwapDecision.admitted).toBe(false)
    expect(adverseVwapDecision.rejectionReason).toBe('THESIS_UNSUPPORTED')

    const adverseRegimeResp = {
      ...baseResp,
      answers: {
        ...baseResp.answers,
        [names.tapeRegime]: {
          type: 'choice' as const,
          choice: 'climactic_exhaustion',
          confidence: 0.85,
          probabilities: {
            orderly_directional: 0.05,
            tight_compression: 0.05,
            erratic_whipsaw: 0.2,
            climactic_exhaustion: 0.7,
          },
        },
      },
    }
    const adverseRegimeDecision = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60OrderFlowDocument,
      request: req,
      rawResponse: adverseRegimeResp,
      symbol: 'SMH',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(adverseRegimeDecision.admitted).toBe(false)
    expect(adverseRegimeDecision.rejectionReason).toBe('REGIME_EXHAUSTION')

    // v60_order_flow questions rejected under historical v60 protocol document.
    const crossVersion = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60Document,
      request: req,
      rawResponse: baseResp,
      symbol: 'SMH',
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(crossVersion.admitted).toBe(false)
    expect(crossVersion.rejectionReason).toBe('FAIL_CLOSED_API_ERROR')
  })

  test('preserves historical v59 and v60 question sets and policy hashes byte-for-byte', () => {
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(v60XenonQuestionSetFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(v60XenonJevPolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(v60OrderFlowXenonQuestionSetFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(v60OrderFlowXenonJevPolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(v60OrderFlowXenonQuestionSetFingerprint).not.toBe(v60XenonQuestionSetFingerprint)
    expect(v60OrderFlowXenonJevPolicyHash).not.toBe(v60XenonJevPolicyHash)
    const historicalV60 = buildV60XenonQuestions('LONG', 'CHART_WITH_OBSERVED_MARKET')
    expect(historicalV60[names.tapeRegime]?.instructions.inspect).toEqual(['`chart`'])
    expect(historicalV60[names.favorableExcursion]?.instructions.focus).toMatch(/VWAP/)
  })
})
