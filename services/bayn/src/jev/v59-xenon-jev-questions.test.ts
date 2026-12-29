import { expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  planXenonProtectiveBracket,
  usdToMicros,
  usdToNotionalMicros,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { decodeJevResponse, prepareJevRequest } from './contract'
import {
  V59_CHOICE_COMPANION_NOULS,
  V59_XENON_JEV_MODEL,
  V59_XENON_ORDER_TAGS,
  V59_XENON_QUESTION_NAMES,
  V59_XENON_SCORE_LEVEL_KEYS,
  applyV59BasketHedgePolicy,
  bandForV59NoulMicros,
  buildV59XenonJevRequest,
  buildXenonCandidateState,
  computeV59RegimeQualityMicros,
  computeV59VwapQualityMicros,
  decodeV59JevResponse,
  deriveCanonicalV59XenonJevPolicyHash,
  evaluateV59ChoiceOrderInvariance,
  evaluateV59XenonJevFilter,
  lintV59XenonJevRequest,
  reverseV59ChoiceOptions,
  shrinkV59ScoreToMicros,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicy,
  v59XenonJevPolicyHash,
  type V59ConvictionTier,
  type V59NoulBand,
  type V59RejectionReason,
  type V59XenonAnswer,
  type V59XenonFilterDecision,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonOrderTag,
} from './v59-xenon-jev-questions'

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

const makeFeatures = (
  tag: XenonOrderTag = 'F1_DIR_SEMI',
  side: XenonDirection = 'LONG',
  symbol = 'NVDA',
): XenonFeatureInputs => ({
  symbol,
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
})

const makeValidScore = (probs: Readonly<Record<string, number>>, confidence = 0.85): V59XenonAnswer => {
  const score = Number(
    V59_XENON_SCORE_LEVEL_KEYS.reduce((sum, key) => sum + Number(key) * (probs[key] ?? 0), 0).toFixed(4),
  )
  return {
    type: 'score',
    score,
    confidence,
    probabilities: probs,
  }
}

const argmaxKey = (probs: Readonly<Record<string, number>>): string =>
  Object.entries(probs).reduce((best, cur) => (cur[1] > best[1] ? cur : best))[0]

const makeValidResponse = (overrides?: {
  catalyst?: number
  excursion?: number
  exhaustionChase?: number
  adverseReversal?: number
  brokenTape?: number
  chartIdentifiable?: number
  vwapIdentifiable?: number
  regimeProbs?: Readonly<Record<string, number>>
  vwapProbs?: Readonly<Record<string, number>>
  scoreProbs?: Readonly<Record<string, number>>
  convictionProbs?: Readonly<Record<string, number>>
  corridorProbs?: Readonly<Record<string, number>>
  tapeProbs?: Readonly<Record<string, number>>
  scoreConf?: number
  model?: string
}): V59XenonJevResponse => {
  const rp = overrides?.regimeProbs ?? {
    orderly_directional: 0.72,
    tight_compression: 0.16,
    erratic_whipsaw: 0.08,
    climactic_exhaustion: 0.04,
  }
  const vp = overrides?.vwapProbs ?? {
    aligned_favorable: 0.7,
    aligned_adverse: 0.06,
    pinned_neutral: 0.18,
    slicing_whipsaw: 0.06,
  }
  const defaultSp = overrides?.scoreProbs ?? { '0': 0.02, '1': 0.05, '2': 0.18, '3': 0.5, '4': 0.25 }
  const scoreConf = overrides?.scoreConf ?? 0.85
  return {
    model: (overrides?.model ?? V59_XENON_JEV_MODEL) as typeof V59_XENON_JEV_MODEL,
    answers: {
      [V59_XENON_QUESTION_NAMES.chartIdentifiable]: { type: 'noul', noul: overrides?.chartIdentifiable ?? 0.9 },
      [V59_XENON_QUESTION_NAMES.tapeRegime]: {
        type: 'choice',
        choice: argmaxKey(rp),
        confidence: 0.88,
        probabilities: rp,
      },
      [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: { type: 'noul', noul: overrides?.vwapIdentifiable ?? 0.88 },
      [V59_XENON_QUESTION_NAMES.vwapPosture]: {
        type: 'choice',
        choice: argmaxKey(vp),
        confidence: 0.85,
        probabilities: vp,
      },
      [V59_XENON_QUESTION_NAMES.catalystConfirmed]: { type: 'noul', noul: overrides?.catalyst ?? 0.82 },
      [V59_XENON_QUESTION_NAMES.favorableExcursion]: { type: 'noul', noul: overrides?.excursion ?? 0.8 },
      [V59_XENON_QUESTION_NAMES.exhaustionChase]: { type: 'noul', noul: overrides?.exhaustionChase ?? 0.12 },
      [V59_XENON_QUESTION_NAMES.adverseReversal]: { type: 'noul', noul: overrides?.adverseReversal ?? 0.1 },
      [V59_XENON_QUESTION_NAMES.brokenTape]: { type: 'noul', noul: overrides?.brokenTape ?? 0.08 },
      [V59_XENON_QUESTION_NAMES.directionalConviction]: makeValidScore(
        overrides?.convictionProbs ?? defaultSp,
        scoreConf,
      ),
      [V59_XENON_QUESTION_NAMES.corridorClarity]: makeValidScore(overrides?.corridorProbs ?? defaultSp, scoreConf),
      [V59_XENON_QUESTION_NAMES.tapeQuality]: makeValidScore(overrides?.tapeProbs ?? defaultSp, scoreConf),
    },
    usage: { input_tokens: 1_150, output_tokens: 84 },
  }
}

const withScoreLegends = (request: V59XenonJevRequest, response: V59XenonJevResponse): V59XenonJevResponse => {
  const answers: Record<string, V59XenonAnswer> = {}
  for (const [name, answer] of Object.entries(response.answers)) {
    const q = request.questions[name]
    if (answer.type === 'score' && q?.type === 'score') {
      answers[name] = {
        ...answer,
        legend: Object.fromEntries(q.criteria.map((criterion, idx) => [String(idx), criterion])),
      }
    } else {
      answers[name] = answer
    }
  }
  return { ...response, answers }
}

const makeOrder = (
  symbol: string,
  tag: XenonOrderTag,
  side: XenonDirection,
  notionalUsd = 20_000,
): XenonPlannedEnterOrder => {
  const stopBps = tag.startsWith('F3_W1A_') ? 300 : 150
  const bracketMicros = planXenonProtectiveBracket({
    symbol,
    side,
    refPriceMicros: usdToMicros(100),
    stopBps,
    stopLimitSlippageBps: 20,
    entryLimitSlippageBps: 10,
  })!
  return {
    action: 'ENTER',
    symbol,
    tag,
    side,
    notionalUsd,
    notionalMicros: usdToNotionalMicros(notionalUsd),
    stopPrice: side === 'LONG' ? 98.5 : 101.5,
    maxHoldMinutes: 119,
    bracketMicros,
  }
}

const makeDecision = (
  symbol: string,
  tag: XenonOrderTag,
  side: XenonDirection,
  admitted: boolean,
  compositeQualityMicros = 750_000n,
): V59XenonFilterDecision => ({
  symbol,
  tag,
  side,
  admitted,
  rejectionReason: admitted ? null : 'RED_FLAG_VETO',
  tier: admitted ? 'HIGH_CONVICTION' : null,
  catalystBand: admitted ? 'YES' : 'NO',
  excursionBand: admitted ? 'YES' : 'NO',
  redFlagBand: 'NO',
  maxRedFlagMicros: 100_000n,
  maxScoreLowerTailMicros: 70_000n,
  compositeQualityMicros,
})

test('zero jaggedness violations across all 8 Xenon tags x both directions with full contract.ts compatibility', () => {
  expect(v59XenonJevPolicyHash).toMatch(/^[0-9a-f]{64}$/)
  expect(v59XenonJevCompletePolicyHash).toMatch(/^[0-9a-f]{64}$/)
  expect(v59XenonJevCompletePolicyHash).not.toBe(
    deriveCanonicalV59XenonJevPolicyHash({
      ...v59XenonJevPolicy,
      erraticWhipsawRegimeWeightMicros: 400_000n,
    }),
  )
  expect(v59XenonJevCompletePolicyHash).not.toBe(
    deriveCanonicalV59XenonJevPolicyHash({
      ...v59XenonJevPolicy,
      pinnedNeutralVwapWeightMicros: 450_000n,
    }),
  )
  for (const tag of V59_XENON_ORDER_TAGS) {
    for (const side of ['LONG', 'SHORT'] as const) {
      const built = Result.getOrThrow(
        buildV59XenonJevRequest({
          features: makeFeatures(tag, side),
          pngBase64: samplePngBase64,
          pngHash: samplePngHash,
        }),
      )
      expect(built.request.model).toBe(V59_XENON_JEV_MODEL)
      expect(built.questionCount).toBe(12)
      expect(built.policyHash).toBe(v59XenonJevPolicyHash)
      expect(built.assetKey).toBe(`bayn_chart_image_${samplePngHash}`)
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

      for (const q of Object.values(built.request.questions)) {
        if (q.type === 'score') {
          expect(q.criteria.length).toBe(5)
          for (const lvl of q.criteria) {
            expect(lvl.what.trim().length).toBeGreaterThan(0)
            expect(lvl.examples.length).toBeGreaterThanOrEqual(1)
            expect(/[0-9]/.test(lvl.what)).toBe(false)
            for (const ex of lvl.examples) expect(/[0-9]/.test(ex)).toBe(false)
          }
        }
      }

      const contractPrepared = Result.getOrThrow(prepareJevRequest(built.request))
      expect(contractPrepared.requestHash).toBe(built.requestHash)
      expect(contractPrepared.requestHash).toBe(built.canonicalHash)

      const legendResp = withScoreLegends(built.request, makeValidResponse())
      expect(Result.isSuccess(decodeJevResponse(contractPrepared.request, legendResp))).toBe(true)
    }
  }
})

test('feature bucketing converts numeric Xenon features into pure categorical words and fails closed on invalid input', () => {
  const assetKey = `bayn_chart_image_${samplePngHash}`
  const semi = Result.getOrThrow(buildXenonCandidateState(makeFeatures('F1_DIR_SEMI', 'LONG', 'NVDA'), assetKey))
  expect(semi.candidate.sectorCluster).toBe('SEMICONDUCTORS')
  expect(semi.candidate.sleeveFamily).toBe('OPENING_TREND_BASKET')
  expect(semi.candidate.basketRole).toBe('DIRECTIONAL_CORE')
  expect(semi.candidate.sessionWindow).toBe('MARKET_OPEN')
  expect(semi.candidate.signalStrengthBucket).toBe('MODERATE')
  expect(semi.candidate.volatilityRegime).toBe('NORMAL')
  expect(semi.candidate.liquidityTier).toBe('DEEP_MEGA_CAP')
  expect(semi.candidate.spreadCondition).toBe('TIGHT')
  expect(semi.candidate.stopWidthBucket).toBe('MODERATE')

  const sparse = Result.getOrThrow(
    buildXenonCandidateState(
      {
        ...makeFeatures('F3_W1A_S', 'SHORT', 'COHR'),
        rawSignalValue: 0.9,
        atr10Bps: 420,
        spreadBps: 6.2,
        wideRecovered: true,
        stopBps: 300,
      },
      assetKey,
    ),
  )
  expect(sparse.candidate.liquidityTier).toBe('THIN_SPARSE')
  expect(sparse.candidate.signalStrengthBucket).toBe('EXTREME')
  expect(sparse.candidate.volatilityRegime).toBe('STRETCHED')
  expect(sparse.candidate.spreadCondition).toBe('WIDE_RECOVERED')
  expect(sparse.candidate.stopWidthBucket).toBe('WIDE')

  expect(Result.isFailure(buildXenonCandidateState({ ...makeFeatures(), atr10Bps: Number.NaN }, assetKey))).toBe(true)
  expect(Result.isFailure(buildXenonCandidateState({ ...makeFeatures(), stopBps: 0 }, assetKey))).toBe(true)
  expect(Result.isFailure(buildXenonCandidateState(makeFeatures(), 'bad_key'))).toBe(true)
})

test('jaggedness linter catches box, numeric/hash state, forbidden macro keys, compound/arithmetic/time/polarity, and missing companion', () => {
  const base = Result.getOrThrow(
    buildV59XenonJevRequest({ features: makeFeatures(), pngBase64: samplePngBase64 }),
  ).request

  const badBox = structuredClone(base) as Record<string, unknown>
  ;(badBox['questions'] as Record<string, unknown>)['bad_box'] = {
    type: 'box',
    instructions: { question: 'Locate pivot?', inspect: ['`chart`'] },
  }
  expect(lintV59XenonJevRequest(badBox).some((i) => i.code === 'box_forbidden')).toBe(true)

  const badNumState = structuredClone(base) as Record<string, unknown>
  ;((badNumState['state'] as Record<string, unknown>)['candidate'] as Record<string, unknown>)['atrValue'] = 240.5
  expect(lintV59XenonJevRequest(badNumState).some((i) => i.code === 'numeric_state')).toBe(true)

  const badHashState = structuredClone(base) as Record<string, unknown>
  ;((badHashState['state'] as Record<string, unknown>)['candidate'] as Record<string, unknown>)['digest'] =
    'deadbeef12345678'
  expect(lintV59XenonJevRequest(badHashState).some((i) => i.code === 'hash')).toBe(true)

  const badChartAsset = structuredClone(base) as Record<string, unknown>
  ;(badChartAsset['state'] as Record<string, unknown>)['chart'] = `bayn_chart_image_${'0'.repeat(64)}`
  expect(lintV59XenonJevRequest(badChartAsset).some((i) => i.code === 'assets')).toBe(true)

  for (const fk of ['macro', 'spy_5m', 'breadth', 'instructions']) {
    const badFk = structuredClone(base) as Record<string, unknown>
    ;(badFk['state'] as Record<string, unknown>)[fk] = 'noisy'
    expect(lintV59XenonJevRequest(badFk).some((i) => i.code === 'forbidden_state_key')).toBe(true)
  }

  const badCompound = structuredClone(base) as Record<string, unknown>
  ;(badCompound['questions'] as Record<string, Record<string, Record<string, unknown>>>)[
    V59_XENON_QUESTION_NAMES.brokenTape
  ]!['instructions']!['question'] = 'Does chart show gaps and thin prints?'
  expect(lintV59XenonJevRequest(badCompound).some((i) => i.code === 'compound')).toBe(true)

  const badArith = structuredClone(base) as Record<string, unknown>
  ;(badArith['questions'] as Record<string, Record<string, Record<string, unknown>>>)[
    V59_XENON_QUESTION_NAMES.brokenTape
  ]!['instructions']!['question'] = 'Does chart show 3 missing bars?'
  expect(lintV59XenonJevRequest(badArith).some((i) => i.code === 'arithmetic')).toBe(true)

  const badTime = structuredClone(base) as Record<string, unknown>
  ;(badTime['questions'] as Record<string, Record<string, Record<string, unknown>>>)[
    V59_XENON_QUESTION_NAMES.favorableExcursion
  ]!['instructions']!['question'] = 'Will price touch emerald before crimson?'
  expect(lintV59XenonJevRequest(badTime).some((i) => i.code === 'time')).toBe(true)

  const badPol = structuredClone(base) as Record<string, unknown>
  ;(badPol['questions'] as Record<string, Record<string, Record<string, unknown>>>)[
    V59_XENON_QUESTION_NAMES.brokenTape
  ]!['criteria']!['false'] = 'Not broken'
  expect(lintV59XenonJevRequest(badPol).some((i) => i.code === 'polarity')).toBe(true)

  const badComp = structuredClone(base) as Record<string, unknown>
  delete (badComp['questions'] as Record<string, unknown>)[V59_XENON_QUESTION_NAMES.vwapIdentifiable]
  expect(lintV59XenonJevRequest(badComp).some((i) => i.code === 'missing_companion_noul')).toBe(true)

  const badScore = structuredClone(base) as Record<string, unknown>
  const scoreQ = (badScore['questions'] as Record<string, Record<string, unknown>>)[
    V59_XENON_QUESTION_NAMES.tapeQuality
  ]!
  scoreQ['criteria'] = (scoreQ['criteria'] as unknown[]).slice(0, 4)
  expect(lintV59XenonJevRequest(badScore).some((i) => i.code === 'score_levels')).toBe(true)
})

test('choice option-order invariance preserves canonicalHash, changes wireOrderHash, and enforces maxAbsDrift <= 0.10', () => {
  const fwd = Result.getOrThrow(buildV59XenonJevRequest({ features: makeFeatures(), pngBase64: samplePngBase64 }))
  const rev = Result.getOrThrow(reverseV59ChoiceOptions(fwd.request))

  expect(lintV59XenonJevRequest(rev.request)).toEqual([])
  expect(rev.canonicalHash).toBe(fwd.canonicalHash)
  expect(rev.requestHash).toBe(fwd.requestHash)
  expect(rev.wireOrderHash).not.toBe(fwd.wireOrderHash)

  for (const choiceName of Object.keys(V59_CHOICE_COMPANION_NOULS)) {
    const fwdQ = fwd.request.questions[choiceName]
    const revQ = rev.request.questions[choiceName]
    expect(fwdQ?.type).toBe('choice')
    expect(revQ?.type).toBe('choice')
    if (fwdQ?.type === 'choice' && revQ?.type === 'choice') {
      expect(Object.keys(revQ.criteria)).toEqual(Object.keys(fwdQ.criteria).toReversed())
    }
  }

  const fwdResp = makeValidResponse()
  const revRespOk = makeValidResponse({
    regimeProbs: {
      orderly_directional: 0.68,
      tight_compression: 0.19,
      erratic_whipsaw: 0.09,
      climactic_exhaustion: 0.04,
    },
  })
  const ok = Result.getOrThrow(evaluateV59ChoiceOrderInvariance(fwd.request, fwdResp, revRespOk))
  expect(ok.questionCount).toBe(2)
  expect(ok.allPassed).toBe(true)
  expect(ok.maxAbsDrift).toBeLessThanOrEqual(0.1)

  const revRespDrift = makeValidResponse({
    vwapProbs: {
      aligned_favorable: 0.45,
      aligned_adverse: 0.06,
      pinned_neutral: 0.43,
      slicing_whipsaw: 0.06,
    },
  })
  const fail = Result.getOrThrow(evaluateV59ChoiceOrderInvariance(fwd.request, fwdResp, revRespDrift))
  expect(fail.allPassed).toBe(false)
  expect(fail.passedCount).toBe(1)
  expect(fail.maxAbsDrift).toBeCloseTo(0.25, 6)
})

test('exhaustive 27-cell truth table, composite floors, red-flag max veto, bimodal guard, and companion guards', () => {
  const built = Result.getOrThrow(buildV59XenonJevRequest({ features: makeFeatures(), pngBase64: samplePngBase64 }))
  const bands: readonly V59NoulBand[] = ['NO', 'UNCERTAIN', 'YES']
  const bandVals: Record<V59NoulBand, number> = { NO: 0.2, UNCERTAIN: 0.55, YES: 0.8 }
  const highScore = { '0': 0.01, '1': 0.02, '2': 0.07, '3': 0.4, '4': 0.5 }
  let cellsTested = 0

  for (const catB of bands) {
    for (const excB of bands) {
      for (const rfB of bands) {
        cellsTested += 1
        const resp = makeValidResponse({
          catalyst: bandVals[catB],
          excursion: bandVals[excB],
          exhaustionChase: bandVals[rfB],
          adverseReversal: 0.1,
          brokenTape: 0.1,
          scoreProbs: highScore,
        })
        const dec = evaluateV59XenonJevFilter({
          request: built.request,
          rawResponse: resp,
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
        })
        let expectedTier: V59ConvictionTier | null = null
        let expectedReason: V59RejectionReason | null = null
        if (rfB === 'YES') expectedReason = 'RED_FLAG_VETO'
        else if (catB === 'NO' || excB === 'NO') expectedReason = 'THESIS_UNSUPPORTED'
        else if (catB === 'UNCERTAIN' && excB === 'UNCERTAIN') expectedReason = 'BOTH_CORE_UNCERTAIN'
        else if (catB === 'YES' && excB === 'YES' && rfB === 'NO') expectedTier = 'HIGH_CONVICTION'
        else if (catB === 'YES' && excB === 'YES' && rfB === 'UNCERTAIN') expectedTier = 'CAUTIOUS_STANDARD'
        else if (
          (catB === 'YES' && excB === 'UNCERTAIN' && rfB === 'NO') ||
          (catB === 'UNCERTAIN' && excB === 'YES' && rfB === 'NO')
        ) {
          expectedTier = 'STANDARD_CONVICTION'
        } else {
          expectedReason = 'MIDDLE_BAND_UNCERTAIN'
        }

        expect(dec.admitted).toBe(expectedTier !== null)
        expect(dec.tier).toBe(expectedTier)
        expect(dec.rejectionReason).toBe(expectedReason)
      }
    }
  }
  expect(cellsTested).toBe(27)

  // Exact band boundaries (zero brittle 0.50 cutoff)
  expect(bandForV59NoulMicros(300_000n)).toBe('NO')
  expect(bandForV59NoulMicros(300_001n)).toBe('UNCERTAIN')
  expect(bandForV59NoulMicros(699_999n)).toBe('UNCERTAIN')
  expect(bandForV59NoulMicros(700_000n)).toBe('YES')

  // Composite floors for passing bands (P(0)+P(1) = 0.30 < 0.35 so bimodal guard does NOT trip)
  const lowScore = { '0': 0.1, '1': 0.2, '2': 0.7, '3': 0, '4': 0 }
  const belowFloor = evaluateV59XenonJevFilter({
    request: built.request,
    rawResponse: makeValidResponse({ catalyst: 0.72, excursion: 0.72, scoreProbs: lowScore, scoreConf: 0.95 }),
    symbol: 'NVDA',
    tag: 'F1_DIR_SEMI',
    side: 'LONG',
  })
  expect(belowFloor.admitted).toBe(false)
  expect(belowFloor.rejectionReason).toBe('COMPOSITE_BELOW_FLOOR')

  const cautiousBelowFloor = evaluateV59XenonJevFilter({
    request: built.request,
    rawResponse: makeValidResponse({
      catalyst: 0.72,
      excursion: 0.72,
      exhaustionChase: 0.45,
      scoreProbs: { '0': 0.05, '1': 0.1, '2': 0.35, '3': 0.35, '4': 0.15 },
      scoreConf: 0.9,
    }),
    symbol: 'NVDA',
    tag: 'F1_DIR_SEMI',
    side: 'LONG',
  })
  expect(cautiousBelowFloor.admitted).toBe(false)
  expect(cautiousBelowFloor.rejectionReason).toBe('MIDDLE_BAND_UNCERTAIN')

  // Red-flag max aggregation: one flag at 0.75 + two at 0.00 (avg 0.25) MUST veto!
  for (const key of ['exhaustionChase', 'adverseReversal', 'brokenTape'] as const) {
    const rfDec = evaluateV59XenonJevFilter({
      request: built.request,
      rawResponse: makeValidResponse({
        exhaustionChase: key === 'exhaustionChase' ? 0.75 : 0,
        adverseReversal: key === 'adverseReversal' ? 0.75 : 0,
        brokenTape: key === 'brokenTape' ? 0.75 : 0,
      }),
      symbol: 'NVDA',
      tag: 'F1_DIR_SEMI',
      side: 'LONG',
    })
    expect(rfDec.admitted).toBe(false)
    expect(rfDec.rejectionReason).toBe('RED_FLAG_VETO')
  }

  // Bimodal lower-tail Score guard: P(0)+P(1) = 0.20 + 0.15 = 0.35 even when mean score >= 2.5
  for (const key of ['convictionProbs', 'corridorProbs', 'tapeProbs'] as const) {
    const bmDec = evaluateV59XenonJevFilter({
      request: built.request,
      rawResponse: makeValidResponse({
        [key]: { '0': 0.2, '1': 0.15, '2': 0, '3': 0.05, '4': 0.6 },
      }),
      symbol: 'NVDA',
      tag: 'F1_DIR_SEMI',
      side: 'LONG',
    })
    expect(bmDec.admitted).toBe(false)
    expect(bmDec.rejectionReason).toBe('BIMODAL_SCORE_RISK')
  }

  // Companion-gated chart readability & exhaustion regime
  expect(
    evaluateV59XenonJevFilter({
      request: built.request,
      rawResponse: makeValidResponse({ chartIdentifiable: 0.25 }),
      symbol: 'NVDA',
      tag: 'F1_DIR_SEMI',
      side: 'LONG',
    }).rejectionReason,
  ).toBe('UNREADABLE_CHART')

  expect(
    evaluateV59XenonJevFilter({
      request: built.request,
      rawResponse: makeValidResponse({
        chartIdentifiable: 0.8,
        regimeProbs: {
          orderly_directional: 0.15,
          tight_compression: 0.1,
          erratic_whipsaw: 0.1,
          climactic_exhaustion: 0.65,
        },
      }),
      symbol: 'NVDA',
      tag: 'F1_DIR_SEMI',
      side: 'LONG',
    }).rejectionReason,
  ).toBe('REGIME_EXHAUSTION')

  // Unidentifiable chart (0.50) does NOT trigger REGIME_EXHAUSTION even if climactic_exhaustion is 0.80
  expect(
    evaluateV59XenonJevFilter({
      request: built.request,
      rawResponse: makeValidResponse({
        chartIdentifiable: 0.5,
        regimeProbs: {
          orderly_directional: 0.05,
          tight_compression: 0.05,
          erratic_whipsaw: 0.1,
          climactic_exhaustion: 0.8,
        },
        scoreProbs: highScore,
      }),
      symbol: 'NVDA',
      tag: 'F1_DIR_SEMI',
      side: 'LONG',
    }).rejectionReason,
  ).not.toBe('REGIME_EXHAUSTION')

  // Pure BigInt shrink & companion-gated helpers
  expect(shrinkV59ScoreToMicros(4, 0)).toBe(500_000n)
  expect(shrinkV59ScoreToMicros(4, 1)).toBe(1_000_000n)
  expect(
    computeV59RegimeQualityMicros(0n, {
      orderly_directional: 0,
      tight_compression: 0,
      erratic_whipsaw: 0,
      climactic_exhaustion: 1,
    }),
  ).toBe(500_000n)
  expect(
    computeV59VwapQualityMicros(1_000_000n, {
      aligned_favorable: 0,
      aligned_adverse: 0,
      pinned_neutral: 1,
      slicing_whipsaw: 0,
    }),
  ).toBe(500_000n)
})

test('fails closed on API errors, wrong model, missing key, unit-mass violations, argmax mismatch, and score mismatch', () => {
  const built = Result.getOrThrow(buildV59XenonJevRequest({ features: makeFeatures(), pngBase64: samplePngBase64 }))

  const missingKey = makeValidResponse()
  delete (missingKey.answers as Record<string, unknown>)[V59_XENON_QUESTION_NAMES.brokenTape]

  const badArgmaxBase = makeValidResponse()
  const badArgmax = {
    ...badArgmaxBase,
    answers: {
      ...badArgmaxBase.answers,
      [V59_XENON_QUESTION_NAMES.tapeRegime]: {
        type: 'choice' as const,
        choice: 'erratic_whipsaw',
        confidence: 0.88,
        probabilities: {
          orderly_directional: 0.72,
          tight_compression: 0.16,
          erratic_whipsaw: 0.08,
          climactic_exhaustion: 0.04,
        },
      },
    },
  }

  const badScoreBase = makeValidResponse()
  const badScore = {
    ...badScoreBase,
    answers: {
      ...badScoreBase.answers,
      [V59_XENON_QUESTION_NAMES.tapeQuality]: {
        type: 'score' as const,
        score: 0,
        confidence: 0.85,
        probabilities: { '0': 0.02, '1': 0.05, '2': 0.18, '3': 0.5, '4': 0.25 },
      },
    },
  }

  const badPayloads: readonly unknown[] = [
    null,
    { error: 'timeout' },
    makeValidResponse({ model: 'jev-1.14.0' }),
    missingKey,
    makeValidResponse({
      regimeProbs: {
        orderly_directional: 0.9,
        tight_compression: 0.9,
        erratic_whipsaw: 0,
        climactic_exhaustion: 0,
      },
    }),
    badArgmax,
    badScore,
  ]

  for (const payload of badPayloads) {
    expect(Result.isFailure(decodeV59JevResponse(built.request, payload))).toBe(true)
    const dec = evaluateV59XenonJevFilter({
      request: built.request,
      rawResponse: payload,
      symbol: 'NVDA',
      tag: 'F1_DIR_SEMI',
      side: 'LONG',
    })
    expect(dec.admitted).toBe(false)
    expect(dec.rejectionReason).toBe('FAIL_CLOSED_API_ERROR')
  }
})

test('exhaustive 16 F3_W1A subsets + 16 F1 subsets + W1B & P2 under STRICT_HEDGE_PRESERVING', () => {
  // F3_W1A (2L + 2S): ALL 16 subsets -> ZERO unhedged baskets!
  const f3Orders = [
    makeOrder('NVDA', 'F3_W1A_L', 'LONG', 21_000),
    makeOrder('AMD', 'F3_W1A_L', 'LONG', 21_000),
    makeOrder('META', 'F3_W1A_S', 'SHORT', 21_000),
    makeOrder('TSLA', 'F3_W1A_S', 'SHORT', 21_000),
  ]
  for (let mask = 0; mask < 16; mask++) {
    const decisionsBySymbol: Record<string, V59XenonFilterDecision> = {}
    for (let i = 0; i < 4; i++) {
      const o = f3Orders[i]!
      const admitted = ((mask >> i) & 1) === 1
      decisionsBySymbol[o.symbol] = makeDecision(o.symbol, o.tag, o.side, admitted, i === 0 ? 800_000n : 700_000n)
    }
    const res = applyV59BasketHedgePolicy({ orders: f3Orders, decisionsBySymbol, mode: 'STRICT_HEDGE_PRESERVING' })
    const nL = res.admittedOrders.filter((o) => o.side === 'LONG').length
    const nS = res.admittedOrders.filter((o) => o.side === 'SHORT').length
    expect(nL).toBe(nS)
    expect(res.unhedgedEmitted).toBe(false)
  }

  // Ranking priority: keep highest-quality long (NVDA) over AMD when 2L + 1S pass
  const r21 = applyV59BasketHedgePolicy({
    orders: f3Orders,
    decisionsBySymbol: {
      NVDA: makeDecision('NVDA', 'F3_W1A_L', 'LONG', true, 860_000n),
      AMD: makeDecision('AMD', 'F3_W1A_L', 'LONG', true, 710_000n),
      META: makeDecision('META', 'F3_W1A_S', 'SHORT', true, 780_000n),
      TSLA: makeDecision('TSLA', 'F3_W1A_S', 'SHORT', false, 200_000n),
    },
    mode: 'STRICT_HEDGE_PRESERVING',
  })
  expect(r21.admittedOrders.map((o) => o.symbol).sort()).toEqual(['META', 'NVDA'])

  // F1 (1 hedge + 3 directional): ALL 16 subsets -> 0 orphan hedges, 0 unhedged baskets!
  const f1Orders = [
    makeOrder('AAPL', 'F1_MEGA_HEDGE', 'SHORT', 30_000),
    makeOrder('NVDA', 'F1_DIR_SEMI', 'LONG', 30_000),
    makeOrder('INTC', 'F1_DIR_SEMI', 'LONG', 30_000),
    makeOrder('QQQ', 'F1_DIR_ETF', 'LONG', 30_000),
  ]
  for (let mask = 0; mask < 16; mask++) {
    const decisionsBySymbol: Record<string, V59XenonFilterDecision> = {}
    for (let i = 0; i < 4; i++) {
      const o = f1Orders[i]!
      const admitted = ((mask >> i) & 1) === 1
      decisionsBySymbol[o.symbol] = makeDecision(o.symbol, o.tag, o.side, admitted)
    }
    const hedgeAdm = (mask & 1) === 1
    const dirCount = ((mask >> 1) & 1) + ((mask >> 2) & 1) + ((mask >> 3) & 1)
    const res = applyV59BasketHedgePolicy({ orders: f1Orders, decisionsBySymbol, mode: 'STRICT_HEDGE_PRESERVING' })
    expect(res.unhedgedEmitted).toBe(false)
    if (!hedgeAdm || dirCount === 0) {
      expect(res.admittedOrders).toEqual([])
      if (hedgeAdm && dirCount === 0) {
        expect(res.orphanHedgeDropped).toBe(true)
        expect(res.droppedReasons['AAPL']).toBe('VETO_ORPHAN_HEDGE')
      }
      if (!hedgeAdm && dirCount > 0) {
        for (let i = 1; i < 4; i++) {
          const dirOrder = f1Orders[i]!
          if (((mask >> i) & 1) === 1) {
            expect(res.droppedReasons[dirOrder.symbol]).toBe('VETO_MISSING_HEDGE')
          } else {
            expect(res.droppedReasons[dirOrder.symbol]).toBe('RED_FLAG_VETO')
          }
        }
      }
    } else {
      const hedgeOut = res.admittedOrders.find((o) => o.symbol === 'AAPL')
      expect(hedgeOut?.notionalUsd).toBeCloseTo(30_000 * (dirCount / 3), 2)
      expect(res.admittedOrders.length).toBe(1 + dirCount)
    }
  }

  // NET_CAPPED_HEDGE_PRESERVING caps unhedged F1 directional legs at 0.50 * equityUsd
  const noHedgeDecs = {
    AAPL: makeDecision('AAPL', 'F1_MEGA_HEDGE', 'SHORT', false),
    NVDA: makeDecision('NVDA', 'F1_DIR_SEMI', 'LONG', true),
    INTC: makeDecision('INTC', 'F1_DIR_SEMI', 'LONG', true),
    QQQ: makeDecision('QQQ', 'F1_DIR_ETF', 'LONG', true),
  }
  const capped = applyV59BasketHedgePolicy({
    orders: f1Orders,
    decisionsBySymbol: noHedgeDecs,
    mode: 'NET_CAPPED_HEDGE_PRESERVING',
    equityUsd: 90_000,
  })
  expect(capped.admittedOrders.reduce((s, o) => s + o.notionalUsd, 0)).toBeLessThanOrEqual(45_000.05)
  expect(capped.unhedgedEmitted).toBe(true)

  // INDEPENDENT_PER_LEG marks unhedgedEmitted = true when hedge is dropped
  const indep = applyV59BasketHedgePolicy({
    orders: f1Orders,
    decisionsBySymbol: noHedgeDecs,
    mode: 'INDEPENDENT_PER_LEG',
  })
  expect(indep.unhedgedEmitted).toBe(true)
  expect(indep.admittedOrders.length).toBe(3)

  // Single-sided W1B and P2 sleeves pass through admitted legs and fail closed on missing decisions
  const w1bOrders = [makeOrder('QQQ', 'F3_W1B_ETF', 'LONG', 40_000)]
  expect(
    applyV59BasketHedgePolicy({
      orders: w1bOrders,
      decisionsBySymbol: { QQQ: makeDecision('QQQ', 'F3_W1B_ETF', 'LONG', true) },
    }).admittedOrders.length,
  ).toBe(1)

  const p2Orders = [makeOrder('NVDA', 'P2_MID_SEMI', 'SHORT', 25_000), makeOrder('SMH', 'P2_MID_ETF', 'SHORT', 25_000)]
  const p2Res = applyV59BasketHedgePolicy({
    orders: p2Orders,
    decisionsBySymbol: { NVDA: makeDecision('NVDA', 'P2_MID_SEMI', 'SHORT', true) },
  })
  expect(p2Res.admittedOrders.map((o) => o.symbol)).toEqual(['NVDA'])
  expect(p2Res.droppedReasons['SMH']).toBe('FAIL_CLOSED_MISSING_DECISION')
})

test('applyV59BasketHedgePolicy enforces 50% equity cap when scaled F1 hedge falls below minOrderNotionalUsd', () => {
  // Exact scenario where scaled hedge drops below minOrderNotionalUsd ($20k) while capped legs remain >= $20k
  const orders = [
    makeOrder('AAPL', 'F1_MEGA_HEDGE', 'SHORT', 30_000),
    makeOrder('NVDA', 'F1_DIR_SEMI', 'LONG', 35_000),
    makeOrder('INTC', 'F1_DIR_SEMI', 'LONG', 35_000),
    makeOrder('QQQ', 'F1_DIR_ETF', 'LONG', 50_000),
  ]
  const decisionsBySymbol = {
    AAPL: makeDecision('AAPL', 'F1_MEGA_HEDGE', 'SHORT', true),
    NVDA: makeDecision('NVDA', 'F1_DIR_SEMI', 'LONG', true),
    INTC: makeDecision('INTC', 'F1_DIR_SEMI', 'LONG', true),
    QQQ: makeDecision('QQQ', 'F1_DIR_ETF', 'LONG', false),
  }

  // STRICT_HEDGE_PRESERVING drops directional legs cleanly
  const strictRes = applyV59BasketHedgePolicy({
    orders,
    decisionsBySymbol,
    mode: 'STRICT_HEDGE_PRESERVING',
    equityUsd: 100_000,
    minOrderNotionalUsd: 20_000,
  })
  expect(strictRes.admittedOrders).toEqual([])
  expect(strictRes.unhedgedEmitted).toBe(false)
  expect(strictRes.droppedReasons['AAPL']).toBe('HEDGE_SCALED_BELOW_MIN_NOTIONAL')
  expect(strictRes.droppedReasons['NVDA']).toBe('VETO_MISSING_HEDGE')
  expect(strictRes.droppedReasons['INTC']).toBe('VETO_MISSING_HEDGE')

  // NET_CAPPED_HEDGE_PRESERVING caps surviving $70k directional exposure at $50k (0.50 * $100k)
  const netCappedRes = applyV59BasketHedgePolicy({
    orders,
    decisionsBySymbol,
    mode: 'NET_CAPPED_HEDGE_PRESERVING',
    equityUsd: 100_000,
    minOrderNotionalUsd: 20_000,
  })
  expect(netCappedRes.droppedReasons['AAPL']).toBe('HEDGE_SCALED_BELOW_MIN_NOTIONAL')
  expect(netCappedRes.admittedOrders.map((o) => o.symbol).sort()).toEqual(['INTC', 'NVDA'])
  expect(netCappedRes.admittedOrders.reduce((s, o) => s + o.notionalUsd, 0)).toBe(50_000)
  expect(netCappedRes.unhedgedEmitted).toBe(true)

  // Codex example: capped legs fall below $30k minimum notional and are dropped cleanly
  const codexOrders = [
    makeOrder('AAPL', 'F1_MEGA_HEDGE', 'SHORT', 36_000),
    makeOrder('NVDA', 'F1_DIR_SEMI', 'LONG', 36_000),
    makeOrder('INTC', 'F1_DIR_SEMI', 'LONG', 36_000),
    makeOrder('QQQ', 'F1_DIR_ETF', 'LONG', 45_000),
  ]
  const codexRes = applyV59BasketHedgePolicy({
    orders: codexOrders,
    decisionsBySymbol,
    mode: 'NET_CAPPED_HEDGE_PRESERVING',
    equityUsd: 100_000,
    minOrderNotionalUsd: 30_000,
  })
  expect(codexRes.admittedOrders).toEqual([])
  expect(codexRes.unhedgedEmitted).toBe(false)
  expect(codexRes.droppedReasons['AAPL']).toBe('HEDGE_SCALED_BELOW_MIN_NOTIONAL')
  expect(codexRes.droppedReasons['NVDA']).toBe('DIR_SCALED_BELOW_MIN_NOTIONAL')
  expect(codexRes.droppedReasons['INTC']).toBe('DIR_SCALED_BELOW_MIN_NOTIONAL')
})

test('applyV59BasketHedgePolicy enforces hedge policy when F1 directional orders have no planned hedge', () => {
  const unhedgedPlanned = [makeOrder('NVDA', 'F1_DIR_SEMI', 'LONG', 60_000)]
  const decisionsBySymbol = {
    NVDA: makeDecision('NVDA', 'F1_DIR_SEMI', 'LONG', true),
  }

  // STRICT_HEDGE_PRESERVING rejects unhedged F1 directional orders even when no hedge was planned
  const strictRes = applyV59BasketHedgePolicy({
    orders: unhedgedPlanned,
    decisionsBySymbol,
    mode: 'STRICT_HEDGE_PRESERVING',
    equityUsd: 100_000,
  })
  expect(strictRes.admittedOrders).toEqual([])
  expect(strictRes.unhedgedEmitted).toBe(false)
  expect(strictRes.droppedReasons['NVDA']).toBe('VETO_MISSING_HEDGE')

  // NET_CAPPED_HEDGE_PRESERVING caps the $60k order at $50k (0.50 * $100k) and marks unhedgedEmitted = true
  const netCappedRes = applyV59BasketHedgePolicy({
    orders: unhedgedPlanned,
    decisionsBySymbol,
    mode: 'NET_CAPPED_HEDGE_PRESERVING',
    equityUsd: 100_000,
  })
  expect(netCappedRes.admittedOrders.map((o) => o.symbol)).toEqual(['NVDA'])
  expect(netCappedRes.admittedOrders[0]?.notionalUsd).toBe(50_000)
  expect(netCappedRes.unhedgedEmitted).toBe(true)
})

test('the P2 allocation switch leaves the v59 model request unchanged', () => {
  expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
})

test('applyV59BasketHedgePolicy enforces SINGLE_LEG_PER_WINDOW on P2_MID without changing F1/F3/W1B', () => {
  const p2Orders = [
    makeOrder('NVDA', 'P2_MID_SEMI', 'LONG', 26_000),
    makeOrder('SMH', 'P2_MID_SEMI', 'LONG', 26_000),
    makeOrder('QQQ', 'P2_MID_ETF', 'LONG', 32_000),
  ]
  const allAdmitted = {
    NVDA: makeDecision('NVDA', 'P2_MID_SEMI', 'LONG', true),
    SMH: makeDecision('SMH', 'P2_MID_SEMI', 'LONG', true),
    QQQ: makeDecision('QQQ', 'P2_MID_ETF', 'LONG', true),
  }

  // Regression: default / UNBOUNDED keeps all three correlated P2_MID legs
  expect(
    applyV59BasketHedgePolicy({ orders: p2Orders, decisionsBySymbol: allAdmitted }).admittedOrders.map((o) => o.symbol),
  ).toEqual(['NVDA', 'SMH', 'QQQ'])
  expect(
    applyV59BasketHedgePolicy({
      orders: p2Orders,
      decisionsBySymbol: allAdmitted,
      p2ConcentrationPolicy: 'UNBOUNDED',
    }).admittedOrders.map((o) => o.symbol),
  ).toEqual(['NVDA', 'SMH', 'QQQ'])

  // SINGLE_LEG_PER_WINDOW admits only first Jev-admitted leg
  const capped = applyV59BasketHedgePolicy({
    orders: p2Orders,
    decisionsBySymbol: allAdmitted,
    p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
  })
  expect(capped.admittedOrders.map((o) => o.symbol)).toEqual(['NVDA'])
  expect(capped.droppedReasons).toEqual({
    SMH: 'VETO_UNHEDGED_P2_CONCENTRATION',
    QQQ: 'VETO_UNHEDGED_P2_CONCENTRATION',
  })

  // Consequential Jev veto: rejecting NVDA promotes SMH and drops QQQ
  const promoted = applyV59BasketHedgePolicy({
    orders: p2Orders,
    decisionsBySymbol: {
      ...allAdmitted,
      NVDA: makeDecision('NVDA', 'P2_MID_SEMI', 'LONG', false),
    },
    p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
  })
  expect(promoted.admittedOrders.map((o) => o.symbol)).toEqual(['SMH'])
  expect(promoted.droppedReasons).toEqual({
    NVDA: 'RED_FLAG_VETO',
    QQQ: 'VETO_UNHEDGED_P2_CONCENTRATION',
  })

  // All legs vetoed -> empty basket
  const vetoedAll = applyV59BasketHedgePolicy({
    orders: p2Orders,
    decisionsBySymbol: {
      NVDA: makeDecision('NVDA', 'P2_MID_SEMI', 'LONG', false),
      SMH: makeDecision('SMH', 'P2_MID_SEMI', 'LONG', false),
      QQQ: makeDecision('QQQ', 'P2_MID_ETF', 'LONG', false),
    },
    p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
  })
  expect(vetoedAll.admittedOrders).toEqual([])

  // Once a P2_MID leg is filled, no additional correlated legs are admitted
  const filledBlocked = applyV59BasketHedgePolicy({
    orders: p2Orders,
    decisionsBySymbol: {
      SMH: makeDecision('SMH', 'P2_MID_SEMI', 'LONG', true),
      QQQ: makeDecision('QQQ', 'P2_MID_ETF', 'LONG', true),
    },
    reconciledFills: new Set(['NVDA']),
    p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
  })
  expect(filledBlocked.admittedOrders.map((o) => o.symbol)).toEqual(['NVDA'])
  expect(filledBlocked.droppedReasons).toEqual({
    SMH: 'VETO_UNHEDGED_P2_CONCENTRATION',
    QQQ: 'VETO_UNHEDGED_P2_CONCENTRATION',
  })

  // F1, F3_W1A, and F3_W1B_ETF remain identical under SINGLE_LEG_PER_WINDOW
  const f1Orders = [
    makeOrder('AAPL', 'F1_MEGA_HEDGE', 'SHORT', 30_000),
    makeOrder('NVDA', 'F1_DIR_SEMI', 'LONG', 30_000),
    makeOrder('QQQ', 'F1_DIR_ETF', 'LONG', 30_000),
  ]
  const f1Decs = {
    AAPL: makeDecision('AAPL', 'F1_MEGA_HEDGE', 'SHORT', true),
    NVDA: makeDecision('NVDA', 'F1_DIR_SEMI', 'LONG', true),
    QQQ: makeDecision('QQQ', 'F1_DIR_ETF', 'LONG', true),
  }
  expect(
    applyV59BasketHedgePolicy({
      orders: f1Orders,
      decisionsBySymbol: f1Decs,
      p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
    }),
  ).toEqual(
    applyV59BasketHedgePolicy({
      orders: f1Orders,
      decisionsBySymbol: f1Decs,
      p2ConcentrationPolicy: 'UNBOUNDED',
    }),
  )

  const f3Orders = [
    makeOrder('NVDA', 'F3_W1A_L', 'LONG', 21_000),
    makeOrder('AMD', 'F3_W1A_L', 'LONG', 21_000),
    makeOrder('META', 'F3_W1A_S', 'SHORT', 21_000),
    makeOrder('TSLA', 'F3_W1A_S', 'SHORT', 21_000),
  ]
  const f3Decs = {
    NVDA: makeDecision('NVDA', 'F3_W1A_L', 'LONG', true),
    AMD: makeDecision('AMD', 'F3_W1A_L', 'LONG', true),
    META: makeDecision('META', 'F3_W1A_S', 'SHORT', true),
    TSLA: makeDecision('TSLA', 'F3_W1A_S', 'SHORT', true),
  }
  expect(
    applyV59BasketHedgePolicy({
      orders: f3Orders,
      decisionsBySymbol: f3Decs,
      p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
    }),
  ).toEqual(
    applyV59BasketHedgePolicy({
      orders: f3Orders,
      decisionsBySymbol: f3Decs,
      p2ConcentrationPolicy: 'UNBOUNDED',
    }),
  )

  const w1bOrders = [makeOrder('QQQ', 'F3_W1B_ETF', 'LONG', 40_000)]
  const w1bDecs = { QQQ: makeDecision('QQQ', 'F3_W1B_ETF', 'LONG', true) }
  expect(
    applyV59BasketHedgePolicy({
      orders: w1bOrders,
      decisionsBySymbol: w1bDecs,
      p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
    }),
  ).toEqual(
    applyV59BasketHedgePolicy({
      orders: w1bOrders,
      decisionsBySymbol: w1bDecs,
      p2ConcentrationPolicy: 'UNBOUNDED',
    }),
  )
})

test('PAPER rolling evidence changes the actual Jev request while leaving the chart and question set frozen', () => {
  const features = makeFeatures('P2_MID_SEMI')
  const baseline = Result.getOrThrow(buildV59XenonJevRequest({ features, pngBase64: samplePngBase64 }))
  const observedMarket = {
    minuteBars: 'GAPS',
    closeVsFiveMinuteVwap: 'BELOW',
    closeVsBollingerBands: 'INSIDE',
    fastVsSlowEma: 'UNAVAILABLE',
    macdVsSignal: 'UNAVAILABLE',
  } as const
  const observed = Result.getOrThrow(
    buildV59XenonJevRequest({
      features: { ...features, observedMarket },
      pngBase64: samplePngBase64,
    }),
  )
  expect(observed.requestHash).not.toBe(baseline.requestHash)
  expect(observed.request.state.candidate.observedMarket).toEqual(observedMarket)
  expect(observed.request.questions).toEqual(baseline.request.questions)
  expect(observed.request.assets).toEqual(baseline.request.assets)
  expect(lintV59XenonJevRequest(observed.request)).toEqual([])
  const changed = Result.getOrThrow(
    buildV59XenonJevRequest({
      features: { ...features, observedMarket: { ...observedMarket, closeVsFiveMinuteVwap: 'ABOVE' } },
      pngBase64: samplePngBase64,
    }),
  )
  expect(changed.requestHash).not.toBe(observed.requestHash)
  expect(baseline.request.state.candidate).not.toHaveProperty('observedMarket')
})
