import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { buildObservedCandidateRequest, makeObservedEntryFixture } from './xenon-observed.test-support'
import { OBSERVED_ON_FLAGS } from './xenon-risk.test-support'
import { observedMarketForCandidate } from './xenon-observed-market'
import { prepareJevRequest } from './contract'
import type { EntryInferenceMaterial } from './entry-inference-input'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV61Document,
} from './protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash } from './protocol-schema'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  V59_CHOICE_COMPANION_NOULS,
  V59_XENON_CHART_LEGEND,
  V59_XENON_JEV_MODEL,
  V59_XENON_ORDER_TAGS,
  V59_XENON_QUESTION_NAMES,
  XENON_QUESTION_SET_VERSIONS,
  XENON_V60_EVIDENCE_MODES,
  XENON_V60_QUESTION_SET_SCHEMA_VERSION,
  buildV59XenonJevRequest,
  buildV60XenonQuestions,
  decodeV59JevResponse,
  evaluateV59XenonJevFilter,
  lintV59XenonJevRequest,
  resolveXenonChartLegend,
  resolveXenonQuestionSetVersion,
  resolveXenonV60EvidenceMode,
  reverseV59ChoiceOptions,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicyHash,
  v60OrderFlowXenonJevPolicyHash,
  v60OrderFlowXenonQuestionSetFingerprint,
  v60XenonQuestionSetFingerprint,
  v60XenonJevPolicyHash,
  type V59XenonQuestion,
  type XenonChartScaleLayout,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonOrderTag,
  type XenonQuestionSetVersion,
} from './v59-xenon-jev-questions'
import { SINGLE_STAGE_MAX_STATE_BYTES, SingleStageChartLegendSchema } from './single-stage-kernel'
import { Schema } from 'effect'
import { buildV59XenonJevRequestCompact } from './v59-xenon-prompt'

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

const samplePngBase64 = renderedChart.dataBase64
const samplePngHash = renderedChart.pngHash

const missingObserved = observedMarketForCandidate({
  technical: undefined,
  symbol: 'NVDA',
  windowEndMs: 60_000,
  observedAtMs: 60_000,
  lastBarAtMs: 0,
  lastCloseMicros: 100_000_000n,
  hasMinuteGaps: true,
})
const alignedLongObserved = {
  ...missingObserved,
  minuteBars: 'COMPLETE',
  technicalAvailability: 'PARTIAL_WARMING',
  closeVsFiveMinuteVwap: 'ABOVE',
  closeVsBollingerBands: 'UPPER_HALF',
  fastVsSlowEma: 'ABOVE',
  macdVsSignal: 'ABOVE',
} as const
const adverseLongObserved = {
  ...alignedLongObserved,
  closeVsFiveMinuteVwap: 'BELOW',
  closeVsBollingerBands: 'BELOW_LOWER',
  fastVsSlowEma: 'BELOW',
  macdVsSignal: 'BELOW',
} as const
const mixedObserved = {
  ...alignedLongObserved,
  fastVsSlowEma: 'BELOW',
  macdVsSignal: 'UNAVAILABLE',
} as const

const makeFeatures = (
  tag: XenonOrderTag = 'F1_DIR_SEMI',
  side: XenonDirection = 'LONG',
  observedMarket?: XenonFeatureInputs['observedMarket'],
): XenonFeatureInputs => ({
  symbol: tag.endsWith('_ETF') ? 'QQQ' : 'NVDA',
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

const makeEntryMaterial = (input: {
  readonly protocol: EntryInferenceMaterial['protocol']
  readonly tag: XenonOrderTag
  readonly side: XenonDirection
  readonly signalMinute: number
}): EntryInferenceMaterial => {
  const featureInputs = makeFeatures(input.tag, input.side)
  const isRolling = input.tag.startsWith('P2_MID')
  const bars = isRolling
    ? sampleBars
    : sampleBars.slice(0, 2).map((bar, idx) => ({ ...bar, minuteBeforeWindowEnd: 2 - idx }))
  const refClose = bars.at(-1)!.close
  const stopPriceMicros = String(Math.round(refClose * (input.side === 'LONG' ? 0.985 : 1.015) * 1_000_000))
  const entryPriceMicros = String(Math.round(refClose * 1_000_000))
  const originatingMinute = isRolling ? input.signalMinute : 1
  const lookbackStartMinute = isRolling ? input.signalMinute - 11 : 0
  const closingBars = isRolling
    ? undefined
    : Array.from({ length: 30 }, (_, idx) => [30 - idx, 99, 100, 98, bars[0]!.open, 1_000] as const)
  return {
    schemaVersion: 'bayn.entry-inference-input.v8',
    protocol: input.protocol,
    chartSource: {
      schemaVersion: 'bayn.chart-source.v1',
      symbol: featureInputs.symbol,
      windowEndAt: '2026-09-04T15:30:00.000Z',
      bars,
    } as EntryInferenceMaterial['chartSource'],
    numericalState: {
      xenonCandidate: {
        schemaVersion: 'bayn.xenon-v59-candidate-context.v1',
        tag: input.tag,
        side: input.side,
        stopBps: featureInputs.stopBps,
        entryPriceMicros,
        stopPriceMicros,
        lookbackStartMinute,
        lookbackEndMinute: input.signalMinute,
        originatingMinute,
        signalMinute: input.signalMinute,
        originatingBarCloseMicros: entryPriceMicros,
        ...(closingBars === undefined ? {} : { openingHistory: closingBars }),
        visibleSessionVwap: bars.map((bar) => bar.close),
        featureInputs: {
          ...featureInputs,
        },
      },
    } as EntryInferenceMaterial['numericalState'],
    funding: {
      bidMicros: entryPriceMicros,
      askMicros: entryPriceMicros,
      capitalMicros: '25000000000',
      cryptoFeeTier: null,
    },
  }
}

describe('V60 Xenon System One question set', () => {
  test('exposes typed question set contracts and deterministic V60 fingerprint distinct from V59', () => {
    expect(XENON_QUESTION_SET_VERSIONS).toEqual(['v59', 'v60', 'v60_order_flow'])
    expect(XENON_V60_EVIDENCE_MODES).toEqual(['CHART_ONLY', 'CHART_WITH_OBSERVED_MARKET'])
    expect(XENON_V60_QUESTION_SET_SCHEMA_VERSION).toBe('bayn.xenon-jev-v60-questions.v1')
    expect(resolveXenonQuestionSetVersion(candidateJevProtocolV59Document)).toBe('v59')
    expect(resolveXenonQuestionSetVersion(candidateJevProtocolV60Document)).toBe('v60')
    expect(resolveXenonQuestionSetVersion(candidateJevProtocolV61Document)).toBe('v60')
    expect(resolveXenonQuestionSetVersion(undefined)).toBe('v59')
    expect(resolveXenonV60EvidenceMode({})).toBe('CHART_ONLY')
    expect(resolveXenonV60EvidenceMode({ observedMarket: alignedLongObserved })).toBe('CHART_WITH_OBSERVED_MARKET')
    expect(v60XenonQuestionSetFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(v60XenonQuestionSetFingerprint).not.toBe(v59XenonJevPolicyHash)
    expect(buildV60XenonQuestions('LONG', 'CHART_ONLY')).toEqual(buildV60XenonQuestions('LONG', 'CHART_ONLY'))
  })

  test('passes jaggedness lint, contract hashing, choice reversal, and filter decoding across all 9 tags x sides x evidence modes', () => {
    for (const tag of V59_XENON_ORDER_TAGS) {
      for (const side of ['LONG', 'SHORT'] as const) {
        const modes = tag.startsWith('P2_MID') ? ([undefined, alignedLongObserved] as const) : ([undefined] as const)
        for (const observedMarket of modes) {
          const features = makeFeatures(tag, side, observedMarket)
          const built = Result.getOrThrow(
            buildV59XenonJevRequest({
              features,
              pngBase64: samplePngBase64,
              pngHash: samplePngHash,
              questionSet: 'v60',
            }),
          )
          const compact = Result.getOrThrow(
            buildV59XenonJevRequestCompact({
              features,
              pngBase64: samplePngBase64,
              pngHash: samplePngHash,
              questionSet: 'v60',
            }),
          )

          expect(compact.request).toEqual(built.request)
          expect(compact.requestHash).toBe(built.requestHash)
          expect(built.request.model).toBe(V59_XENON_JEV_MODEL)
          expect(built.questionCount).toBe(12)
          expect(Object.keys(built.request.questions).sort()).toEqual(Object.values(V59_XENON_QUESTION_NAMES).sort())
          expect(lintV59XenonJevRequest(built.request)).toEqual([])

          const types = Object.values(built.request.questions).map((q) => q.type)
          expect(types.filter((t) => t === 'noul').length).toBe(7)
          expect(types.filter((t) => t === 'choice').length).toBe(2)
          expect(types.filter((t) => t === 'score').length).toBe(3)
          expect(types.every((t) => t !== ('box' as string))).toBe(true)

          for (const [choiceName, companionName] of Object.entries(V59_CHOICE_COMPANION_NOULS)) {
            expect(built.request.questions[choiceName]?.type).toBe('choice')
            expect(built.request.questions[companionName]?.type).toBe('noul')
          }

          const regimeQ = built.request.questions[V59_XENON_QUESTION_NAMES.tapeRegime]
          expect(regimeQ?.type).toBe('choice')
          if (regimeQ?.type === 'choice') {
            expect(Object.keys(regimeQ.criteria).sort()).toEqual([
              'climactic_exhaustion',
              'erratic_whipsaw',
              'orderly_directional',
              'tight_compression',
            ])
          }

          const vwapQ = built.request.questions[V59_XENON_QUESTION_NAMES.vwapPosture]
          expect(vwapQ?.type).toBe('choice')
          if (vwapQ?.type === 'choice') {
            expect(Object.keys(vwapQ.criteria).sort()).toEqual([
              'aligned_adverse',
              'aligned_favorable',
              'pinned_neutral',
              'slicing_whipsaw',
            ])
          }

          const reversed = Result.getOrThrow(reverseV59ChoiceOptions(built.request))
          expect(lintV59XenonJevRequest(reversed.request)).toEqual([])
          expect(reversed.requestHash).toBe(built.requestHash)
          expect(built.policyHash).toBe(v60XenonJevPolicyHash)
          expect(reversed.policyHash).toBe(built.policyHash)
          expect(built.policyHash).not.toBe(v59XenonJevPolicyHash)
          expect(reversed.wireOrderHash).not.toBe(built.wireOrderHash)

          const contractPrepared = Result.getOrThrow(prepareJevRequest(built.request))
          expect(contractPrepared.requestHash).toBe(built.requestHash)

          const validResp = makeV59Response(built.request)
          expect(Result.isSuccess(decodeV59JevResponse(built.request, validResp))).toBe(true)
          const decision = evaluateV59XenonJevFilter({
            request: built.request,
            rawResponse: validResp,
            symbol: features.symbol,
            tag,
            side,
          })
          expect(decision.admitted).toBe(true)
          expect(decision.tier).toBe('HIGH_CONVICTION')
        }
      }
    }
  })

  test('replaces unverifiable predictive wording with grounded observable judgments and zero numerals', () => {
    const bannedPatterns = [
      /likely to touch/i,
      /how liquid/i,
      /tape readability/i,
      /\bpredict\b/i,
      /\bforecast\b/i,
      /[0-9]/,
    ]
    for (const side of ['LONG', 'SHORT'] as const) {
      for (const mode of XENON_V60_EVIDENCE_MODES) {
        const questions = buildV60XenonQuestions(side, mode)
        const texts = collectQuestionStrings(questions)
        for (const text of texts) {
          for (const pattern of bannedPatterns) {
            expect(pattern.test(text)).toBe(false)
          }
        }
        const joined = texts.join('\n')
        expect(joined).not.toContain('closeVsBollingerBands')
        expect(joined).not.toContain('macdVsSignal')
        expect(joined).not.toContain('fastVsSlowEma')
        expect(joined).not.toContain('closeVsFiveMinuteVwap')
        if (mode === 'CHART_ONLY') {
          expect(joined).not.toContain('candidate.observedMarket')
        } else {
          expect(joined).toContain('`candidate.observedMarket`')
        }
      }
    }
  })

  test('contrasts LONG vs SHORT, opening vs rolling, and missing/mixed/adverse/aligned observedMarket states', () => {
    const longOpening = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('F1_DIR_SEMI', 'LONG'),
        pngBase64: samplePngBase64,
        questionSet: 'v60',
      }),
    )
    const shortOpening = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('F1_DIR_SEMI', 'SHORT'),
        pngBase64: samplePngBase64,
        questionSet: 'v60',
      }),
    )
    const v59Opening = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('F1_DIR_SEMI', 'LONG'),
        pngBase64: samplePngBase64,
        questionSet: 'v59',
      }),
    )
    expect(longOpening.requestHash).not.toBe(shortOpening.requestHash)
    expect(longOpening.requestHash).not.toBe(v59Opening.requestHash)

    const longText = collectQuestionStrings(longOpening.request.questions).join('\n')
    const shortText = collectQuestionStrings(shortOpening.request.questions).join('\n')
    expect(longText).toContain('upper side')
    expect(longText).toContain('red bearish')
    expect(shortText).toContain('lower side')
    expect(shortText).toContain('green bullish')

    const rollingChartOnly = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG'),
        pngBase64: samplePngBase64,
        questionSet: 'v60',
      }),
    )
    const rollingAligned = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG', alignedLongObserved),
        pngBase64: samplePngBase64,
        questionSet: 'v60',
      }),
    )
    const rollingAdverse = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG', adverseLongObserved),
        pngBase64: samplePngBase64,
        questionSet: 'v60',
      }),
    )
    const rollingMixed = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG', mixedObserved),
        pngBase64: samplePngBase64,
        questionSet: 'v60',
      }),
    )
    const rollingMissing = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG', missingObserved),
        pngBase64: samplePngBase64,
        questionSet: 'v60',
      }),
    )

    expect(collectQuestionStrings(rollingChartOnly.request.questions).join('\n')).not.toContain(
      'candidate.observedMarket',
    )
    expect(
      rollingAligned.request.questions[V59_XENON_QUESTION_NAMES.favorableExcursion]?.instructions.inspect,
    ).toContain('`candidate.observedMarket`')
    expect(rollingAligned.request.questions[V59_XENON_QUESTION_NAMES.brokenTape]?.instructions.inspect).toContain(
      '`candidate.observedMarket`',
    )
    expect(rollingAligned.request.questions[V59_XENON_QUESTION_NAMES.tapeQuality]?.instructions.inspect).toContain(
      '`candidate.observedMarket`',
    )

    const request = rollingAligned.request
    const names = V59_XENON_QUESTION_NAMES
    for (const name of [names.catalystConfirmed, names.tapeRegime, names.vwapPosture, names.exhaustionChase]) {
      expect(request.questions[name]).toEqual(v59Opening.request.questions[name])
    }
    for (const [name, field] of [
      [names.directionalConviction, 'peerContext'],
      [names.adverseReversal, 'marketContext'],
      [names.tapeQuality, 'tapeContext'],
      [names.favorableExcursion, 'observedMarket'],
    ] as const) {
      expect(request.questions[name]?.instructions.inspect).toContain('`candidate.' + field + '`')
      const missing = structuredClone(request)
      Reflect.deleteProperty(missing.state.candidate, field)
      expect(
        lintV59XenonJevRequest(missing).some(
          (issue) => issue.code === 'state_path' && issue.path === '$.questions.' + name,
        ),
      ).toBe(true)
    }

    const hashes = new Set([
      rollingChartOnly.requestHash,
      rollingAligned.requestHash,
      rollingAdverse.requestHash,
      rollingMixed.requestHash,
      rollingMissing.requestHash,
    ])
    expect(hashes.size).toBe(5)
    for (const built of [rollingChartOnly, rollingAligned, rollingAdverse, rollingMixed, rollingMissing]) {
      expect(lintV59XenonJevRequest(built.request)).toEqual([])
      expect(Result.isSuccess(decodeV59JevResponse(built.request, makeV59Response(built.request)))).toBe(true)
    }
  })

  test('compact builder rejects invalid questionSet and lint flags dangling candidate.observedMarket references', () => {
    const invalidQuestionSet = buildV59XenonJevRequestCompact({
      features: makeFeatures('F1_DIR_SEMI', 'LONG'),
      pngBase64: samplePngBase64,
      questionSet: 'v99' as XenonQuestionSetVersion,
    })
    expect(Result.isFailure(invalidQuestionSet)).toBe(true)

    const chartOnly = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG'),
        pngBase64: samplePngBase64,
        questionSet: 'v60',
      }),
    ).request
    const dangling = structuredClone(chartOnly) as {
      questions: Record<string, V59XenonQuestion>
    }
    dangling.questions = buildV60XenonQuestions('LONG', 'CHART_WITH_OBSERVED_MARKET')
    const issues = lintV59XenonJevRequest(dangling)
    expect(issues.some((issue) => issue.code === 'state_path')).toBe(true)
  })

  test('integrates V60 questions through buildV59XenonJevRequestFromEntryInput with trusted protocol binding', () => {
    const v59Input = makeEntryMaterial({
      protocol: candidateJevProtocolV59Document,
      tag: 'F1_DIR_SEMI',
      side: 'LONG',
      signalMinute: 1,
    })
    const v59Built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(v59Input))
    const v59Assets = v59Built.jevRequest.assets!
    const v59Direct = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('F1_DIR_SEMI', 'LONG'),
        pngBase64: v59Assets[Object.keys(v59Assets)[0]!]!.data_base64,
        questionSet: 'v59',
      }),
    )
    expect(v59Built.jevRequestHash).toBe(v59Direct.requestHash)

    const v60OpeningInput = makeEntryMaterial({
      protocol: candidateJevProtocolV60Document,
      tag: 'F1_DIR_SEMI',
      side: 'LONG',
      signalMinute: 1,
    })
    const v60OpeningBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(v60OpeningInput))
    expect(v60OpeningBuilt.jevRequestHash).not.toBe(v59Built.jevRequestHash)
    expect(
      collectQuestionStrings(
        (v60OpeningBuilt.jevRequest as unknown as { readonly questions: Record<string, V59XenonQuestion> }).questions,
      ).join('\n'),
    ).not.toContain('candidate.observedMarket')

    const { built: v60RollingBuilt } = buildObservedCandidateRequest(
      makeObservedEntryFixture().owned.verified,
      OBSERVED_ON_FLAGS,
      'AMD',
    )
    expect(lintV59XenonJevRequest(v60RollingBuilt.jevRequest)).toEqual([])
    expect(
      collectQuestionStrings(
        (v60RollingBuilt.jevRequest as unknown as { readonly questions: Record<string, V59XenonQuestion> }).questions,
      ).join('\n'),
    ).toContain('`candidate.observedMarket`')

    const forgedV60Input = makeEntryMaterial({
      protocol: { ...candidateJevProtocolV60Document, equityPolicyHash: '0'.repeat(64) },
      tag: 'F1_DIR_SEMI',
      side: 'LONG',
      signalMinute: 1,
    })
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(forgedV60Input))).toBe(true)
  })

  test('pins the executable V60 policy and preserves deployed V59 identities', () => {
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(v60XenonQuestionSetFingerprint).toBe('5bc05bbb89840644f1724672ce92c5fcf1ff0a63743c399882053088c803bebe')
    expect(v60XenonJevPolicyHash).toBe('e9531337d1d3234d68aa2936447f96fa9e4eaf339409f8192f93d48dd3e26c8b')
    expect(v60OrderFlowXenonQuestionSetFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(v60OrderFlowXenonJevPolicyHash).toMatch(/^[0-9a-f]{64}$/)
  })

  test('documents split-scale bracket inset in legend without breaking lint, size budget, or unified V59/V60 legends', () => {
    expect(resolveXenonChartLegend()).toBe(V59_XENON_CHART_LEGEND)
    expect(resolveXenonChartLegend({ mode: 'unified' })).toBe(V59_XENON_CHART_LEGEND)

    const layouts: readonly XenonChartScaleLayout[] = [
      { mode: 'split_bracket_inset', stopInMainPane: false, targetInMainPane: false },
      { mode: 'split_bracket_inset', stopInMainPane: true, targetInMainPane: false },
      { mode: 'split_bracket_inset', stopInMainPane: false, targetInMainPane: true },
      { mode: 'split_bracket_inset', stopInMainPane: true, targetInMainPane: true },
    ]
    const seen = new Set<string>()
    for (const layout of layouts) {
      if (layout.mode !== 'split_bracket_inset') continue
      const legend = resolveXenonChartLegend(layout)
      expect(legend.price_scale_layout).toContain('separate wider full-bracket scale')
      expect(legend.price_scale_layout).toContain('vertical positions are not shared across the split')
      expect(legend.right_bracket_inset).toContain('true proportional stop and excursion corridor distance')
      expect(legend.crimson_dashed_line).toContain(
        layout.stopInMainPane
          ? 'in both left candle pane and right bracket inset'
          : 'off-scale beyond left candle pane',
      )
      expect(legend.emerald_dashed_line).toContain(
        layout.targetInMainPane
          ? 'in both left candle pane and right bracket inset'
          : 'off-scale beyond left candle pane',
      )
      expect(Schema.is(SingleStageChartLegendSchema)(legend)).toBe(true)
      seen.add(JSON.stringify(legend))

      const features = makeFeatures('P2_MID_SEMI', 'LONG', alignedLongObserved)
      const built = Result.getOrThrow(
        buildV59XenonJevRequest({
          features,
          pngBase64: samplePngBase64,
          pngHash: samplePngHash,
          questionSet: 'v60',
          chartScaleLayout: layout,
        }),
      )
      const compact = Result.getOrThrow(
        buildV59XenonJevRequestCompact({
          features,
          pngBase64: samplePngBase64,
          pngHash: samplePngHash,
          questionSet: 'v60',
          chartScaleLayout: layout,
        }),
      )
      expect(compact.request).toEqual(built.request)
      expect(compact.requestHash).toBe(built.requestHash)
      expect(built.request.state.legend).toEqual(legend)
      expect(lintV59XenonJevRequest(built.request)).toEqual([])
      expect(Buffer.byteLength(JSON.stringify(built.request.state), 'utf8')).toBeLessThan(SINGLE_STAGE_MAX_STATE_BYTES)
      expect(Result.isSuccess(reverseV59ChoiceOptions(built.request, 'v60'))).toBe(true)

      // V59 rejects split_bracket_inset layout.
      expect(
        Result.isFailure(
          buildV59XenonJevRequest({
            features: makeFeatures('F1_DIR_SEMI', 'LONG'),
            pngBase64: samplePngBase64,
            pngHash: samplePngHash,
            questionSet: 'v59',
            chartScaleLayout: layout,
          }),
        ),
      ).toBe(true)
    }
    expect(seen.size).toBe(4)

    // Partial split-scale legend keys fail both schema and lint closed.
    const partialA = { ...V59_XENON_CHART_LEGEND, price_scale_layout: 'split vertical scale' }
    const partialB = { ...V59_XENON_CHART_LEGEND, right_bracket_inset: 'compressed inset' }
    expect(Schema.is(SingleStageChartLegendSchema)(partialA)).toBe(false)
    expect(Schema.is(SingleStageChartLegendSchema)(partialB)).toBe(false)
    const baseReq = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('P2_MID_SEMI', 'LONG'),
        pngBase64: samplePngBase64,
        pngHash: samplePngHash,
        questionSet: 'v60',
      }),
    ).request
    expect(
      lintV59XenonJevRequest({ ...baseReq, state: { ...baseReq.state, legend: partialA } }).some(
        (i) => i.code === 'legend_scale' && i.path === '$.state.legend',
      ),
    ).toBe(true)
    expect(
      lintV59XenonJevRequest({ ...baseReq, state: { ...baseReq.state, legend: partialB } }).some(
        (i) => i.code === 'legend_scale' && i.path === '$.state.legend',
      ),
    ).toBe(true)

    // Calm V60 EntryInferenceMaterial emits split-scale legend; wide volatile V60 stays unified.
    const { built: calmBuilt } = buildObservedCandidateRequest(
      makeObservedEntryFixture().owned.verified,
      OBSERVED_ON_FLAGS,
      'AMD',
    )
    expect(calmBuilt.jevRequest.state.legend.price_scale_layout).toContain('separate wider full-bracket scale')
    expect(calmBuilt.jevRequest.state.legend.right_bracket_inset).toContain('diagonal callout lines')
    expect(calmBuilt.jevRequest.state.legend.crimson_dashed_line).toContain('off-scale beyond left candle pane')
    expect(calmBuilt.jevRequest.state.legend.emerald_dashed_line).toContain('off-scale beyond left candle pane')
    expect(lintV59XenonJevRequest(calmBuilt.jevRequest)).toEqual([])
    expect(Buffer.byteLength(JSON.stringify(calmBuilt.jevRequest.state), 'utf8')).toBeLessThan(
      SINGLE_STAGE_MAX_STATE_BYTES,
    )

    const volatileBars: VisualBar[] = Array.from({ length: 30 }, (_, i) => {
      const open = 100 + (i % 2 === 0 ? -1.8 : 1.8)
      const close = 100 + (i % 2 === 0 ? 1.8 : -1.8)
      return {
        minuteBeforeWindowEnd: 30 - i,
        open,
        high: Math.max(open, close) + 0.6,
        low: Math.min(open, close) - 0.6,
        close,
        volume: 20_000,
      }
    })
    const volatileClose = volatileBars.at(-1)!.close
    const volatileInput: EntryInferenceMaterial = {
      schemaVersion: 'bayn.entry-inference-input.v8',
      protocol: candidateJevProtocolV60Document,
      chartSource: {
        schemaVersion: 'bayn.chart-source.v1',
        symbol: 'NVDA',
        windowEndAt: '2026-09-04T15:30:00.000Z',
        bars: volatileBars,
      } as EntryInferenceMaterial['chartSource'],
      numericalState: {
        xenonCandidate: {
          schemaVersion: 'bayn.xenon-v59-candidate-context.v1',
          tag: 'P2_MID_SEMI',
          side: 'LONG',
          stopBps: 150,
          entryPriceMicros: String(Math.round(volatileClose * 1_000_000)),
          stopPriceMicros: String(Math.round(volatileClose * 0.985 * 1_000_000)),
          lookbackStartMinute: 108,
          lookbackEndMinute: 119,
          originatingMinute: 119,
          signalMinute: 119,
          originatingBarCloseMicros: String(Math.round(volatileClose * 1_000_000)),
          visibleSessionVwap: volatileBars.map((b) => b.close),
          featureInputs: makeFeatures('P2_MID_SEMI', 'LONG'),
        },
      } as unknown as EntryInferenceMaterial['numericalState'],
      funding: {
        bidMicros: String(Math.round(volatileClose * 1_000_000)),
        askMicros: String(Math.round(volatileClose * 1_000_000)),
        capitalMicros: '25000000000',
        cryptoFeeTier: null,
      },
    }
    const volatileBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(volatileInput))
    expect(volatileBuilt.jevRequest.state.legend).toEqual(V59_XENON_CHART_LEGEND)
    expect(volatileBuilt.jevRequest.state.legend.price_scale_layout).toBeUndefined()
    expect(volatileBuilt.jevRequest.state.legend.right_bracket_inset).toBeUndefined()
  })
})
