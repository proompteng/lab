import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { strictParseOptions } from '../schemas'
import { renderAnnotatedChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import {
  V55_JEV_MODEL,
  V55JevResponseSchema,
  buildV55SingleStageRequest,
  compareV55RankedCandidates,
  computeRegimeQualityMicros,
  decodeV55JevResponse,
  evaluateAllChoiceOrderInvariance,
  evaluateChoiceOrderInvariance,
  evaluateV55SingleStageProposal,
  lintV55JevRequest,
  rankV55AdmittedCandidates,
  reverseV55ChoiceOptions,
  shrinkScoreToMicros,
  v55ProposalQuestionNames,
  v55SharedQuestionNames,
  v55SingleStagePolicy,
  type V55CandidatePromptInput,
  type V55JevResponse,
} from './v55-single-stage-questions'

const sampleBars: VisualBar[] = Array.from({ length: 20 }, (_, i) => ({
  minuteBeforeWindowEnd: 20 - i,
  open: 100 + i * 0.1,
  high: 100.3 + i * 0.1,
  low: 99.8 + i * 0.1,
  close: 100.15 + i * 0.1,
  volume: 10_000,
}))

const samplePngBase64 = Result.getOrThrow(renderAnnotatedChart(sampleBars, { referencePrice: 102 })).dataBase64

const sampleCandidates: readonly V55CandidatePromptInput[] = [
  {
    setup: 'SUPPORT_RECOVERY',
    direction: 'LONG',
    latestCloseVsStructure: 'ABOVE',
    latestCloseVsVwap: 'ABOVE',
    stopDistanceBps: 28n,
    targetDistanceBps: 56n,
    rewardRiskBps: 20_000n,
    pivotTouchCount: 3,
    pngBase64: samplePngBase64,
  },
  {
    setup: 'BASE_BREAKOUT',
    direction: 'LONG',
    latestCloseVsStructure: 'ABOVE',
    latestCloseVsVwap: 'ABOVE',
    stopDistanceBps: 32n,
    targetDistanceBps: 48n,
    rewardRiskBps: 15_000n,
    pivotTouchCount: 5,
    pngBase64: samplePngBase64,
  },
  {
    setup: 'RESISTANCE_REJECTION',
    direction: 'SHORT',
    latestCloseVsStructure: 'BELOW',
    latestCloseVsVwap: 'BELOW',
    stopDistanceBps: 24n,
    targetDistanceBps: 42n,
    rewardRiskBps: 17_500n,
    pivotTouchCount: 2,
    pngBase64: samplePngBase64,
  },
]

const makeHealthyResponse = (
  setup: 'SUPPORT_RECOVERY' | 'BASE_BREAKOUT' | 'RESISTANCE_REJECTION',
  overrides: Partial<V55JevResponse['answers']> = {},
): V55JevResponse => {
  const names = v55ProposalQuestionNames(setup)
  const baseAnswers: Record<string, V55JevResponse['answers'][string]> = {
    [v55SharedQuestionNames.regimeIdentifiable]: { type: 'noul', noul: 0.85 },
    [v55SharedQuestionNames.regime]: {
      type: 'choice',
      choice: 'clean_trend_continuation',
      confidence: 0.78,
      probabilities: {
        clean_trend_continuation: 0.72,
        range_breakout: 0.16,
        choppy_range: 0.08,
        exhaustion_reversal: 0.04,
      },
    },
    [v55SharedQuestionNames.vwapAlignment]: {
      type: 'choice',
      choice: 'bullish_above_vwap',
      confidence: 0.8,
      probabilities: {
        bullish_above_vwap: 0.8,
        bearish_below_vwap: 0.05,
        pinned_at_vwap: 0.1,
        whipsawing_vwap: 0.05,
      },
    },
    [v55SharedQuestionNames.volumeHealthy]: { type: 'noul', noul: 0.82 },
    [v55SharedQuestionNames.tapeClarity]: {
      type: 'score',
      score: 3.2,
      confidence: 0.75,
      probabilities: { '0': 0.02, '1': 0.04, '2': 0.12, '3': 0.36, '4': 0.46 },
    },
    [names.targetBeforeStop]: { type: 'noul', noul: 0.72 },
    [names.confirmed]: { type: 'noul', noul: 0.84 },
    [names.exhaustionTrap]: { type: 'noul', noul: 0.14 },
    [names.cleanliness]: {
      type: 'score',
      score: 3.09,
      confidence: 0.7,
      probabilities: { '0': 0.03, '1': 0.05, '2': 0.14, '3': 0.36, '4': 0.42 },
    },
    [names.momentum]: {
      type: 'score',
      score: 3.03,
      confidence: 0.68,
      probabilities: { '0': 0.03, '1': 0.06, '2': 0.16, '3': 0.35, '4': 0.4 },
    },
    [names.pathClarity]: {
      type: 'score',
      score: 3.26,
      confidence: 0.72,
      probabilities: { '0': 0.02, '1': 0.04, '2': 0.1, '3': 0.34, '4': 0.5 },
    },
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) baseAnswers[k] = v
  }
  return {
    model: V55_JEV_MODEL,
    answers: baseAnswers,
    usage: { input_tokens: 1_550, output_tokens: 0 },
  }
}

test('builds clean single-stage v55 jev-1.16.0 requests for 1..3 brackets with zero jaggedness issues and zero Box', () => {
  for (const count of [1, 2, 3] as const) {
    const built = Result.getOrThrow(
      buildV55SingleStageRequest({
        symbol: 'MU',
        candidates: sampleCandidates.slice(0, count),
      }),
    )
    expect(built.request.model).toBe('jev-1.16.0')
    expect(built.questionCount).toBe(5 + count * 6)
    expect(Object.keys(built.request.assets).length).toBe(count)
    expect('instructions' in built.request.state).toBe(false)
    expect('macroLeadLagRegime' in built.request.state).toBe(false)

    // Zero Box questions, zero legacy stop_invalidates or target_obstructed questions
    for (const [name, q] of Object.entries(built.request.questions)) {
      expect((q as { type: string }).type).not.toBe('box')
      expect(name).not.toContain('stop_invalidates')
      expect(name).not.toContain('target_obstructed')
    }

    const lintIssues = lintV55JevRequest(built.request)
    expect(lintIssues).toEqual([])

    // Reversed-Choice probe also passes jaggedness lint with zero issues & distinct wireOrderHash
    const reversed = Result.getOrThrow(reverseV55ChoiceOptions(built.request))
    expect(lintV55JevRequest(reversed.request)).toEqual([])
    expect(reversed.wireOrderHash).not.toBe(built.wireOrderHash)
    expect(reversed.canonicalHash).toBe(built.canonicalHash)

    const fwdRegime = built.request.questions[v55SharedQuestionNames.regime]
    const revRegime = reversed.request.questions[v55SharedQuestionNames.regime]
    expect(fwdRegime?.type).toBe('choice')
    expect(revRegime?.type).toBe('choice')
    if (fwdRegime?.type === 'choice' && revRegime?.type === 'choice') {
      expect(Object.keys(revRegime.criteria)).toEqual(Object.keys(fwdRegime.criteria).toReversed())
    }
  }

  // Multipart asset mode also passes lint cleanly
  const multipart = Result.getOrThrow(
    buildV55SingleStageRequest({
      symbol: 'MU',
      candidates: sampleCandidates.slice(0, 1),
      assetTransport: 'multipart',
    }),
  )
  expect(lintV55JevRequest(multipart.request)).toEqual([])
})

test('jaggedness linter catches Box questions, state.instructions, macro fields, numeric state, and compound prompts', () => {
  const valid = Result.getOrThrow(
    buildV55SingleStageRequest({ symbol: 'AAPL', candidates: sampleCandidates.slice(0, 1) }),
  ).request

  const withBox = structuredClone(valid) as Record<string, unknown>
  ;(withBox['questions'] as Record<string, unknown>)['bad_box'] = { type: 'box', instructions: 'support box' }
  expect(lintV55JevRequest(withBox).some((i) => i.code === 'box_forbidden')).toBe(true)

  const withInstructions = structuredClone(valid) as Record<string, unknown>
  ;(withInstructions['state'] as Record<string, unknown>)['instructions'] = 'prose prompt'
  expect(lintV55JevRequest(withInstructions).some((i) => i.code === 'forbidden_state_key')).toBe(true)

  const withMacro = structuredClone(valid) as Record<string, unknown>
  ;(withMacro['state'] as Record<string, unknown>)['macroLeadLagRegime'] = 'NEUTRAL'
  expect(lintV55JevRequest(withMacro).some((i) => i.code === 'forbidden_state_key')).toBe(true)

  const withNumeric = structuredClone(valid) as Record<string, unknown>
  ;(withNumeric['state'] as Record<string, unknown>)['rawPrice'] = 105.42
  expect(lintV55JevRequest(withNumeric).some((i) => i.code === 'numeric_state')).toBe(true)

  const withCompound = structuredClone(valid) as Record<string, unknown>
  ;(withCompound['questions'] as Record<string, unknown>)['bad_compound'] = {
    type: 'noul',
    instructions: { question: 'Is price rising and holding above support?', inspect: ['`charts.SUPPORT_RECOVERY`'] },
    criteria: { true: 'Strong rise', false: 'Flat drift' },
  }
  expect(lintV55JevRequest(withCompound).some((i) => i.code === 'compound')).toBe(true)
})

test('confidence-shrunk score aggregation shrinks zero-confidence noise to 0.50 and preserves full-confidence signal', () => {
  expect(shrinkScoreToMicros(4, 0)).toBe(500_000n)
  expect(shrinkScoreToMicros(0, 0)).toBe(500_000n)
  expect(shrinkScoreToMicros(4, 1)).toBe(1_000_000n)
  expect(shrinkScoreToMicros(0, 1)).toBe(0n)
  expect(shrinkScoreToMicros(3, 0.5)).toBe(625_000n)

  // choppy_range must be explicitly penalized (0.35 weight, NOT 1.00) and gated by companion Noul
  const choppyHighId = computeRegimeQualityMicros(1.0, {
    clean_trend_continuation: 0.0,
    range_breakout: 0.0,
    choppy_range: 1.0,
    exhaustion_reversal: 0.0,
  })
  expect(choppyHighId).toBe(350_000n)

  const unidentifiableRegime = computeRegimeQualityMicros(0.0, {
    clean_trend_continuation: 0.0,
    range_breakout: 0.0,
    choppy_range: 0.0,
    exhaustion_reversal: 1.0,
  })
  expect(unidentifiableRegime).toBe(500_000n)
})

test('enforces bimodal lower-tail veto P(level=0) >= 0.35, any-red-flag max veto, regime veto, and flat 1.0x sizing', () => {
  const names = v55ProposalQuestionNames('SUPPORT_RECOVERY')

  // Healthy setup admitted with strictly flat 1.0x sizing (10_000n bps)
  const admitted = Result.getOrThrow(
    evaluateV55SingleStageProposal({
      symbol: 'MU',
      setup: 'SUPPORT_RECOVERY',
      direction: 'LONG',
      modeledGainMicros: 150_000_000n,
      modeledLossMicros: 100_000_000n,
      response: makeHealthyResponse('SUPPORT_RECOVERY'),
    }),
  )
  expect(admitted.admitted).toBe(true)
  expect(admitted.tier).toBe('HIGH')
  expect(admitted.sizingMultiplierBps).toBe(v55SingleStagePolicy.flatSizingMultiplierBps)
  expect(admitted.sizingMultiplierBps).toBe(10_000n)

  // Bimodal trap: mean score 2.4 looks OK, but P(0) = 0.40 >= 0.35 MUST veto!
  const bimodal = Result.getOrThrow(
    evaluateV55SingleStageProposal({
      symbol: 'MU',
      setup: 'SUPPORT_RECOVERY',
      direction: 'LONG',
      modeledGainMicros: 150_000_000n,
      modeledLossMicros: 100_000_000n,
      response: makeHealthyResponse('SUPPORT_RECOVERY', {
        [names.momentum]: {
          type: 'score',
          score: 2.4,
          confidence: 0.5,
          probabilities: { '0': 0.4, '1': 0.0, '2': 0.0, '3': 0.0, '4': 0.6 },
        },
      }),
    }),
  )
  expect(bimodal.admitted).toBe(false)
  expect(bimodal.rejectionReason).toBe('BIMODAL_SCORE_RISK')
  expect(bimodal.sizingMultiplierBps).toBe(0n)

  // Any-red-flag max veto: exhaustion_trap >= 0.70 overrides high setup & momentum
  const exhausted = Result.getOrThrow(
    evaluateV55SingleStageProposal({
      symbol: 'MU',
      setup: 'SUPPORT_RECOVERY',
      direction: 'LONG',
      modeledGainMicros: 150_000_000n,
      modeledLossMicros: 100_000_000n,
      response: makeHealthyResponse('SUPPORT_RECOVERY', {
        [names.exhaustionTrap]: { type: 'noul', noul: 0.72 },
      }),
    }),
  )
  expect(exhausted.admitted).toBe(false)
  expect(exhausted.rejectionReason).toBe('EXHAUSTION_TRAP')

  // Regime exhaustion veto (gated by companion Noul >= 0.65)
  const regimeVeto = Result.getOrThrow(
    evaluateV55SingleStageProposal({
      symbol: 'MU',
      setup: 'SUPPORT_RECOVERY',
      direction: 'LONG',
      modeledGainMicros: 150_000_000n,
      modeledLossMicros: 100_000_000n,
      response: makeHealthyResponse('SUPPORT_RECOVERY', {
        [v55SharedQuestionNames.regimeIdentifiable]: { type: 'noul', noul: 0.8 },
        [v55SharedQuestionNames.regime]: {
          type: 'choice',
          choice: 'exhaustion_reversal',
          confidence: 0.75,
          probabilities: {
            clean_trend_continuation: 0.1,
            range_breakout: 0.05,
            choppy_range: 0.15,
            exhaustion_reversal: 0.7,
          },
        },
      }),
    }),
  )
  expect(regimeVeto.admitted).toBe(false)
  expect(regimeVeto.rejectionReason).toBe('REGIME_EXHAUSTION')
})

test('ranks admitted candidates by exact BigInt EV/risk cross-multiplication and checks Choice order invariance', () => {
  const strongEv = Result.getOrThrow(
    evaluateV55SingleStageProposal({
      symbol: 'MU',
      setup: 'SUPPORT_RECOVERY',
      direction: 'LONG',
      modeledGainMicros: 180_000_000n,
      modeledLossMicros: 100_000_000n,
      response: makeHealthyResponse('SUPPORT_RECOVERY'),
    }),
  )
  const weakerRr = Result.getOrThrow(
    evaluateV55SingleStageProposal({
      symbol: 'AAPL',
      setup: 'BASE_BREAKOUT',
      direction: 'LONG',
      modeledGainMicros: 110_000_000n,
      modeledLossMicros: 100_000_000n,
      response: makeHealthyResponse('BASE_BREAKOUT'),
    }),
  )
  expect(compareV55RankedCandidates(strongEv, weakerRr)).toBeLessThan(0)
  const ranked = rankV55AdmittedCandidates([weakerRr, strongEv])
  expect(ranked.map((r) => r.symbol)).toEqual(['MU', 'AAPL'])

  const fwd = makeHealthyResponse('SUPPORT_RECOVERY')
  const stableRev = makeHealthyResponse('SUPPORT_RECOVERY', {
    [v55SharedQuestionNames.regime]: {
      type: 'choice',
      choice: 'clean_trend_continuation',
      confidence: 0.75,
      probabilities: {
        clean_trend_continuation: 0.69,
        range_breakout: 0.18,
        choppy_range: 0.09,
        exhaustion_reversal: 0.04,
      },
    },
  })
  const driftPass = Result.getOrThrow(evaluateChoiceOrderInvariance(fwd, stableRev))
  expect(driftPass.passed).toBe(true)
  expect(driftPass.choiceAgreed).toBe(true)
  expect(driftPass.maxAbsDrift).toBeLessThanOrEqual(0.1)

  const unstableRev = makeHealthyResponse('SUPPORT_RECOVERY', {
    [v55SharedQuestionNames.regime]: {
      type: 'choice',
      choice: 'choppy_range',
      confidence: 0.55,
      probabilities: {
        clean_trend_continuation: 0.3,
        range_breakout: 0.1,
        choppy_range: 0.5,
        exhaustion_reversal: 0.1,
      },
    },
  })
  const driftFail = Result.getOrThrow(evaluateChoiceOrderInvariance(fwd, unstableRev))
  expect(driftFail.passed).toBe(false)
  expect(driftFail.maxAbsDrift).toBeGreaterThan(0.1)
})

test('fails closed when any Score probability distribution omits level 0 or any key in 0..4', () => {
  const names = v55ProposalQuestionNames('SUPPORT_RECOVERY')
  const missingZero = makeHealthyResponse('SUPPORT_RECOVERY', {
    [names.momentum]: {
      type: 'score',
      score: 3.2,
      confidence: 0.7,
      // Missing '0' key: must NEVER default P(0) to 0 risk!
      probabilities: { '1': 0.1, '2': 0.2, '3': 0.3, '4': 0.4 },
    },
  })
  expect(Result.isFailure(Schema.decodeUnknownResult(V55JevResponseSchema, strictParseOptions)(missingZero))).toBe(true)
  expect(
    Result.isFailure(
      evaluateV55SingleStageProposal({
        symbol: 'MU',
        setup: 'SUPPORT_RECOVERY',
        direction: 'LONG',
        modeledGainMicros: 150_000_000n,
        modeledLossMicros: 100_000_000n,
        response: missingZero,
      }),
    ),
  ).toBe(true)

  const extraKey = makeHealthyResponse('SUPPORT_RECOVERY', {
    [names.cleanliness]: {
      type: 'score',
      score: 3.2,
      confidence: 0.7,
      probabilities: { '0': 0.05, '1': 0.05, '2': 0.1, '3': 0.3, '4': 0.4, '5': 0.1 },
    },
  })
  expect(Result.isFailure(Schema.decodeUnknownResult(V55JevResponseSchema, strictParseOptions)(extraKey))).toBe(true)
  expect(
    Result.isFailure(
      evaluateV55SingleStageProposal({
        symbol: 'MU',
        setup: 'SUPPORT_RECOVERY',
        direction: 'LONG',
        modeledGainMicros: 150_000_000n,
        modeledLossMicros: 100_000_000n,
        response: extraKey,
      }),
    ),
  ).toBe(true)
})

test('evaluateAllChoiceOrderInvariance checks EVERY Choice question including vwap_trend_alignment', () => {
  const built = Result.getOrThrow(
    buildV55SingleStageRequest({ symbol: 'MU', candidates: sampleCandidates.slice(0, 1) }),
  )
  const fwd = makeHealthyResponse('SUPPORT_RECOVERY')
  // intraday_regime is identical (0.00 drift), but vwap_trend_alignment drifts by 0.30 (> 0.10)!
  const revVwapDrifted = makeHealthyResponse('SUPPORT_RECOVERY', {
    [v55SharedQuestionNames.vwapAlignment]: {
      type: 'choice',
      choice: 'pinned_at_vwap',
      confidence: 0.5,
      probabilities: {
        bullish_above_vwap: 0.5,
        bearish_below_vwap: 0.05,
        pinned_at_vwap: 0.4,
        whipsawing_vwap: 0.05,
      },
    },
  })

  const report = Result.getOrThrow(evaluateAllChoiceOrderInvariance(built.request, fwd, revVwapDrifted))
  expect(report.questionCount).toBe(2)
  expect(report.passedCount).toBe(1)
  expect(report.allPassed).toBe(false)
  expect(report.maxAbsDrift).toBeCloseTo(0.3, 6)
})

test('rejects Score probability-mass violations, Score/distribution expected-value contradictions, and mismatched request answers', () => {
  const built = Result.getOrThrow(
    buildV55SingleStageRequest({ symbol: 'MU', candidates: sampleCandidates.slice(0, 1) }),
  )
  const names = v55ProposalQuestionNames('SUPPORT_RECOVERY')

  // Valid response decodes cleanly against exact request
  const healthy = makeHealthyResponse('SUPPORT_RECOVERY')
  expect(Result.isSuccess(decodeV55JevResponse(built.request, healthy))).toBe(true)

  // Score expected-value contradiction: score = 4 with all mass on level 1
  const contradictoryScore = makeHealthyResponse('SUPPORT_RECOVERY', {
    [names.momentum]: {
      type: 'score',
      score: 4,
      confidence: 0.99,
      probabilities: { '0': 0, '1': 1, '2': 0, '3': 0, '4': 0 },
    },
  })
  expect(Result.isFailure(decodeV55JevResponse(built.request, contradictoryScore))).toBe(true)
  expect(
    Result.isFailure(
      evaluateV55SingleStageProposal({
        symbol: 'MU',
        setup: 'SUPPORT_RECOVERY',
        direction: 'LONG',
        modeledGainMicros: 150_000_000n,
        modeledLossMicros: 100_000_000n,
        response: contradictoryScore,
      }),
    ),
  ).toBe(true)

  // Score probability mass fails unit-sum check (sum = 0.70, well outside ±0.005/level tolerance)
  const badMassScore = makeHealthyResponse('SUPPORT_RECOVERY', {
    [names.cleanliness]: {
      type: 'score',
      score: 2.0,
      confidence: 0.5,
      probabilities: { '0': 0.1, '1': 0.1, '2': 0.3, '3': 0.1, '4': 0.1 },
    },
  })
  expect(Result.isFailure(decodeV55JevResponse(built.request, badMassScore))).toBe(true)
  expect(
    Result.isFailure(
      evaluateV55SingleStageProposal({
        symbol: 'MU',
        setup: 'SUPPORT_RECOVERY',
        direction: 'LONG',
        modeledGainMicros: 150_000_000n,
        modeledLossMicros: 100_000_000n,
        response: badMassScore,
      }),
    ),
  ).toBe(true)

  // Choice argmax contradiction (selected option is not max probability)
  const badChoiceArgmax = makeHealthyResponse('SUPPORT_RECOVERY', {
    [v55SharedQuestionNames.regime]: {
      type: 'choice',
      choice: 'choppy_range',
      confidence: 0.78,
      probabilities: {
        clean_trend_continuation: 0.72,
        range_breakout: 0.16,
        choppy_range: 0.08,
        exhaustion_reversal: 0.04,
      },
    },
  })
  expect(Result.isFailure(decodeV55JevResponse(built.request, badChoiceArgmax))).toBe(true)
  expect(
    Result.isFailure(
      evaluateV55SingleStageProposal({
        symbol: 'MU',
        setup: 'SUPPORT_RECOVERY',
        direction: 'LONG',
        modeledGainMicros: 150_000_000n,
        modeledLossMicros: 100_000_000n,
        response: badChoiceArgmax,
      }),
    ),
  ).toBe(true)

  // Missing question key in response fails request-aware decoder
  const missingQuestion = {
    ...healthy,
    answers: Object.fromEntries(Object.entries(healthy.answers).filter(([k]) => k !== names.pathClarity)),
  }
  expect(Result.isFailure(decodeV55JevResponse(built.request, missingQuestion))).toBe(true)

  // Wrong answer type for requested question fails request-aware decoder
  const wrongType = makeHealthyResponse('SUPPORT_RECOVERY', {
    [names.confirmed]: {
      type: 'choice',
      choice: 'clean_trend_continuation',
      confidence: 0.9,
      probabilities: { clean_trend_continuation: 0.9, choppy_range: 0.1 },
    },
  })
  expect(Result.isFailure(decodeV55JevResponse(built.request, wrongType))).toBe(true)

  // Extra/mismatched Choice option key fails request-aware decoder
  const wrongChoiceKeys = makeHealthyResponse('SUPPORT_RECOVERY', {
    [v55SharedQuestionNames.regime]: {
      type: 'choice',
      choice: 'clean_trend_continuation',
      confidence: 0.78,
      probabilities: {
        clean_trend_continuation: 0.72,
        range_breakout: 0.16,
        choppy_range: 0.08,
        unexpected_option: 0.04,
      },
    },
  })
  expect(Result.isFailure(decodeV55JevResponse(built.request, wrongChoiceKeys))).toBe(true)
})
