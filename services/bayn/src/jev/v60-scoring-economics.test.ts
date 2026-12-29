import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { RiskOutcome } from '../execution/contracts'
import { quantityScale } from '../quantity'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { decideJevEntry, prepareJevDecisionEvidence } from './decision'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash } from './protocol-schema'
import { compileJevEntry } from './runtime'
import {
  V59_XENON_JEV_MODEL,
  V59_XENON_QUESTION_NAMES,
  V59_XENON_SCORE_LEVEL_KEYS,
  buildV59XenonJevRequest,
  computeV59RegimeQualityMicros,
  computeV59VwapQualityMicros,
  computeV60RegimeQualityMicros,
  computeV60VwapQualityMicros,
  deriveScoreConfidenceMicros,
  evaluateV59XenonJevFilter,
  shrinkV59ScoreToMicros,
  shrinkV60ScoreToMicros,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicyHash,
  v60XenonJevPolicyHash,
  type V59XenonAnswer,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonOrderTag,
} from './v59-xenon-jev-questions'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_ON_FLAGS as OBSERVED_1X_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS as OBSERVED_3X_FLAGS,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'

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

const makeFeatures = (
  tag: XenonOrderTag = 'P2_MID_SEMI',
  side: XenonDirection = 'LONG',
  symbol = 'NVDA',
): XenonFeatureInputs => ({
  symbol,
  tag,
  side,
  rawSignalValue: 28,
  atr10Bps: 240,
  volScale: 1,
  dvol10Usd: 2_000_000_000,
  tobUsd: 45_000,
  spreadBps: 1.1,
  wideRecovered: false,
  stopBps: 150,
})

const makeRequest = (side: XenonDirection, tag: XenonOrderTag = 'P2_MID_SEMI', symbol = 'NVDA') =>
  Result.getOrThrow(
    buildV59XenonJevRequest({
      features: makeFeatures(tag, side, symbol),
      pngBase64: renderedChart.dataBase64,
      pngHash: renderedChart.pngHash,
      questionSet: 'v60',
    }),
  ).request

const argmaxKey = (probs: Readonly<Record<string, number>>): string =>
  Object.entries(probs).reduce((best, cur) => (cur[1] > best[1] ? cur : best))[0]

const makeScoreAnswer = (probs: Readonly<Record<string, number>>, confidence = 0.85): V59XenonAnswer => ({
  type: 'score',
  score: Number(V59_XENON_SCORE_LEVEL_KEYS.reduce((s, k) => s + Number(k) * (probs[k] ?? 0), 0).toFixed(4)),
  confidence,
  probabilities: probs,
})

type ResponseOverrides = {
  catalyst?: number
  excursion?: number
  exhaustionChase?: number
  adverseReversal?: number
  brokenTape?: number
  chartIdentifiable?: number
  vwapIdentifiable?: number
  regimeProbs?: Readonly<Record<string, number>>
  regimeChoice?: string
  regimeConf?: number
  vwapProbs?: Readonly<Record<string, number>>
  vwapChoice?: string
  vwapConf?: number
  scoreProbs?: Readonly<Record<string, number>>
  convictionProbs?: Readonly<Record<string, number>>
  corridorProbs?: Readonly<Record<string, number>>
  tapeProbs?: Readonly<Record<string, number>>
  scoreConf?: number
  convictionConf?: number
  corridorConf?: number
  tapeConf?: number
}

const makeResponse = (request: V59XenonJevRequest, overrides?: ResponseOverrides): V59XenonJevResponse => {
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
  const defaultSp = overrides?.scoreProbs ?? { '0': 0.02, '1': 0.04, '2': 0.14, '3': 0.5, '4': 0.3 }
  const defaultConf = overrides?.scoreConf ?? 0.85
  const rawAnswers: Record<string, V59XenonAnswer> = {
    [V59_XENON_QUESTION_NAMES.chartIdentifiable]: { type: 'noul', noul: overrides?.chartIdentifiable ?? 0.92 },
    [V59_XENON_QUESTION_NAMES.tapeRegime]: {
      type: 'choice',
      choice: overrides?.regimeChoice ?? argmaxKey(rp),
      confidence: overrides?.regimeConf ?? 0.88,
      probabilities: rp,
    },
    [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: { type: 'noul', noul: overrides?.vwapIdentifiable ?? 0.9 },
    [V59_XENON_QUESTION_NAMES.vwapPosture]: {
      type: 'choice',
      choice: overrides?.vwapChoice ?? argmaxKey(vp),
      confidence: overrides?.vwapConf ?? 0.86,
      probabilities: vp,
    },
    [V59_XENON_QUESTION_NAMES.catalystConfirmed]: { type: 'noul', noul: overrides?.catalyst ?? 0.85 },
    [V59_XENON_QUESTION_NAMES.favorableExcursion]: { type: 'noul', noul: overrides?.excursion ?? 0.82 },
    [V59_XENON_QUESTION_NAMES.exhaustionChase]: { type: 'noul', noul: overrides?.exhaustionChase ?? 0.1 },
    [V59_XENON_QUESTION_NAMES.adverseReversal]: { type: 'noul', noul: overrides?.adverseReversal ?? 0.08 },
    [V59_XENON_QUESTION_NAMES.brokenTape]: { type: 'noul', noul: overrides?.brokenTape ?? 0.06 },
    [V59_XENON_QUESTION_NAMES.directionalConviction]: makeScoreAnswer(
      overrides?.convictionProbs ?? defaultSp,
      overrides?.convictionConf ?? defaultConf,
    ),
    [V59_XENON_QUESTION_NAMES.corridorClarity]: makeScoreAnswer(
      overrides?.corridorProbs ?? defaultSp,
      overrides?.corridorConf ?? defaultConf,
    ),
    [V59_XENON_QUESTION_NAMES.tapeQuality]: makeScoreAnswer(
      overrides?.tapeProbs ?? defaultSp,
      overrides?.tapeConf ?? defaultConf,
    ),
  }
  const answers: Record<string, V59XenonAnswer> = {}
  for (const [name, answer] of Object.entries(rawAnswers)) {
    const q = request.questions[name]
    answers[name] =
      answer.type === 'score' && q?.type === 'score'
        ? { ...answer, legend: Object.fromEntries(q.criteria.map((c, idx) => [String(idx), c])) }
        : answer
  }
  return {
    model: V59_XENON_JEV_MODEL,
    answers,
    usage: { input_tokens: 1_100, output_tokens: 80 },
  }
}

const evalV60 = (
  side: XenonDirection,
  admission: 'VETO_ONLY' | 'CONVICTION',
  overrides?: ResponseOverrides,
  requestOverride?: { readonly request: V59XenonJevRequest; readonly symbol?: string; readonly side?: XenonDirection },
) => {
  const tag: XenonOrderTag = admission === 'VETO_ONLY' ? 'F1_DIR_SEMI' : 'P2_MID_SEMI'
  const request = requestOverride?.request ?? makeRequest(side, tag)
  return evaluateV59XenonJevFilter({
    protocol: candidateJevProtocolV60Document,
    admission,
    request,
    rawResponse: makeResponse(request, overrides),
    symbol: requestOverride?.symbol ?? 'NVDA',
    tag,
    side: requestOverride?.side ?? side,
  })
}

const p2Orders = (fixture: ReturnType<typeof makeScaleFixture>, featureFlags: typeof OBSERVED_1X_FLAGS) =>
  Result.getOrThrow(
    evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags }),
  ).fullOriginatingOrders.filter((o) => o.action === 'ENTER')

describe('V60 Jev answer-to-side economics and calibrated evidence', () => {
  test('pure TypeSafe confidence, one-sided shrinkage, and regime/VWAP quality helpers match exact micros math', () => {
    expect(deriveScoreConfidenceMicros({ '0': 0, '1': 0, '2': 0, '3': 0, '4': 1 })).toBe(1_000_000n)
    expect(deriveScoreConfidenceMicros({ '0': 0.2, '1': 0.2, '2': 0.2, '3': 0.2, '4': 0.2 })).toBe(0n)
    expect(deriveScoreConfidenceMicros({ '0': 0.34, '1': 0, '2': 0, '3': 0, '4': 0.66 })).toBe(0n)
    expect(deriveScoreConfidenceMicros({ '0': 0, '1': 0, '2': 0, '3': 0.5, '4': 0.5 })).toBe(583_333n)
    expect(deriveScoreConfidenceMicros({ '0': 0.02, '1': 0.04, '2': 0.14, '3': 0.5, '4': 0.3 })).toBe(516_667n)
    // Tied modes (3 and 4) take worst-case confidence (m=4 gives spread 0.8 -> 1 - 0.8/1.2 = 333_333n).
    expect(deriveScoreConfidenceMicros({ '0': 0, '1': 0, '2': 0.2, '3': 0.4, '4': 0.4 })).toBe(333_333n)

    // Spurious reported confidence=0.99 is capped at derived confidence; adverse scores (< 0.50) are never lifted.
    expect(shrinkV60ScoreToMicros(2, 0.99, { '0': 0.2, '1': 0.2, '2': 0.2, '3': 0.2, '4': 0.2 })).toBe(500_000n)
    expect(shrinkV60ScoreToMicros(3.2, 0.99, { '0': 0, '1': 0, '2': 0.2, '3': 0.4, '4': 0.4 })).toBe(600_000n)
    expect(shrinkV60ScoreToMicros(1.66, 0, { '0': 0, '1': 0.34, '2': 0.66, '3': 0, '4': 0 })).toBe(415_000n)
    expect(shrinkV60ScoreToMicros(4, 0.99, { '0': 0, '1': 0, '2': 0, '3': 0, '4': 1 })).toBe(995_000n)

    // Regime: orderly=1.0, tight_compression=0.50 neutral, erratic_whipsaw=0.0, climactic_exhaustion=0.0.
    expect(
      computeV60RegimeQualityMicros(1_000_000n, {
        orderly_directional: 1,
        tight_compression: 0,
        erratic_whipsaw: 0,
        climactic_exhaustion: 0,
      }),
    ).toBe(1_000_000n)
    expect(
      computeV60RegimeQualityMicros(1_000_000n, {
        orderly_directional: 0,
        tight_compression: 1,
        erratic_whipsaw: 0,
        climactic_exhaustion: 0,
      }),
    ).toBe(500_000n)
    expect(
      computeV60RegimeQualityMicros(1_000_000n, {
        orderly_directional: 0,
        tight_compression: 0,
        erratic_whipsaw: 1,
        climactic_exhaustion: 0,
      }),
    ).toBe(0n)
    expect(
      computeV60RegimeQualityMicros(0n, {
        orderly_directional: 0,
        tight_compression: 0,
        erratic_whipsaw: 0,
        climactic_exhaustion: 1,
      }),
    ).toBe(500_000n)
    // One-sided gating: adverse regime (< 0.50) is never lifted toward 0.50 by partial identifiableMicros.
    expect(
      computeV60RegimeQualityMicros(750_000n, {
        orderly_directional: 0,
        tight_compression: 0.4,
        erratic_whipsaw: 0.6,
        climactic_exhaustion: 0,
      }),
    ).toBe(200_000n)

    // VWAP: aligned_favorable=1.0, pinned_neutral=0.50, adverse=0.0; one-sided gating.
    expect(
      computeV60VwapQualityMicros(1_000_000n, {
        aligned_favorable: 0,
        aligned_adverse: 0,
        pinned_neutral: 1,
        slicing_whipsaw: 0,
      }),
    ).toBe(500_000n)
    expect(
      computeV60VwapQualityMicros(750_000n, {
        aligned_favorable: 0,
        aligned_adverse: 0.6,
        pinned_neutral: 0.4,
        slicing_whipsaw: 0,
      }),
    ).toBe(200_000n)
  })

  describe.each(['LONG', 'SHORT'] as const)('%s side paired evidence cases', (side) => {
    test('admits positive evidence and rejects flat/uninformative evidence in both VETO_ONLY and CONVICTION', () => {
      const positive = evalV60(side, 'CONVICTION')
      expect(positive.admitted).toBe(true)
      expect(positive.tier).toBe('HIGH_CONVICTION')

      const positiveVetoOnly = evalV60(side, 'VETO_ONLY')
      expect(positiveVetoOnly.admitted).toBe(true)

      const flatOverrides: ResponseOverrides = {
        catalyst: 0.5,
        excursion: 0.5,
        exhaustionChase: 0.2,
        adverseReversal: 0.2,
        brokenTape: 0.2,
        chartIdentifiable: 0.5,
        vwapIdentifiable: 0.5,
        regimeProbs: {
          orderly_directional: 0.25,
          tight_compression: 0.25,
          erratic_whipsaw: 0.25,
          climactic_exhaustion: 0.25,
        },
        vwapProbs: { aligned_favorable: 0.25, aligned_adverse: 0.25, pinned_neutral: 0.25, slicing_whipsaw: 0.25 },
        scoreProbs: { '0': 0, '1': 0.1, '2': 0.8, '3': 0.1, '4': 0 },
        scoreConf: 0.9,
      }
      expect(evalV60(side, 'VETO_ONLY', flatOverrides)).toMatchObject({
        admitted: false,
        rejectionReason: 'MIDDLE_BAND_UNCERTAIN',
        compositeQualityMicros: 500_000n,
      })
      expect(evalV60(side, 'CONVICTION', flatOverrides)).toMatchObject({
        admitted: false,
        rejectionReason: 'BOTH_CORE_UNCERTAIN',
        compositeQualityMicros: 500_000n,
      })
    })

    test('rejects conflicting evidence: opposite-end bimodal Score, tied Choices, red-flag conflict, and adverse conviction', () => {
      for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
        // P(0)+P(1) = 0.34 < 0.35 threshold, but opposite-end split has derived score confidence = 0.
        expect(
          evalV60(side, admission, {
            convictionProbs: { '0': 0.34, '1': 0, '2': 0, '3': 0, '4': 0.66 },
            convictionConf: 0.99,
          }),
        ).toMatchObject({ admitted: false, rejectionReason: 'BIMODAL_SCORE_RISK' })

        // Tied favorable vs adverse VWAP posture.
        expect(
          evalV60(side, admission, {
            vwapIdentifiable: 0.9,
            vwapProbs: { aligned_favorable: 0.45, aligned_adverse: 0.45, pinned_neutral: 0.1, slicing_whipsaw: 0 },
          }),
        ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })

        // Tied favorable vs climactic exhaustion regime.
        expect(
          evalV60(side, admission, {
            chartIdentifiable: 0.92,
            regimeProbs: {
              orderly_directional: 0.45,
              tight_compression: 0.1,
              erratic_whipsaw: 0,
              climactic_exhaustion: 0.45,
            },
          }),
        ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })

        // Positive thesis contradicting >= 0.50 red flags.
        for (const rfKey of ['adverseReversal', 'exhaustionChase', 'brokenTape'] as const) {
          expect(evalV60(side, admission, { catalyst: 0.85, excursion: 0.85, [rfKey]: 0.55 })).toMatchObject({
            admitted: false,
            rejectionReason: 'MIDDLE_BAND_UNCERTAIN',
          })
        }

        // Positive thesis contradicting net-adverse directional conviction (mean 1.66 < 2.0).
        expect(
          evalV60(side, admission, {
            catalyst: 0.85,
            excursion: 0.85,
            convictionProbs: { '0': 0, '1': 0.34, '2': 0.66, '3': 0, '4': 0 },
            convictionConf: 0.9,
          }),
        ).toMatchObject({ admitted: false, rejectionReason: 'THESIS_UNSUPPORTED' })
      }
    })

    test('rejects reversed/wrong-side bindings, mismatched symbol, adverse plurality Choices, and net-adverse VETO_ONLY', () => {
      const oppositeSide: XenonDirection = side === 'LONG' ? 'SHORT' : 'LONG'
      const request = makeRequest(side, 'P2_MID_SEMI', 'NVDA')

      expect(evalV60(side, 'CONVICTION', undefined, { request, side: oppositeSide })).toMatchObject({
        admitted: false,
        rejectionReason: 'FAIL_CLOSED_API_ERROR',
        compositeQualityMicros: 0n,
      })
      expect(evalV60(side, 'VETO_ONLY', undefined, { request, symbol: 'AMD' })).toMatchObject({
        admitted: false,
        rejectionReason: 'FAIL_CLOSED_API_ERROR',
        compositeQualityMicros: 0n,
      })

      for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
        // Adverse plurality VWAP posture (adverse=0.48 < 0.50, but wins argmax and exceeds 0.30).
        expect(
          evalV60(side, admission, {
            vwapIdentifiable: 0.9,
            vwapProbs: { aligned_favorable: 0.05, aligned_adverse: 0.48, pinned_neutral: 0.47, slicing_whipsaw: 0 },
          }),
        ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })

        // Adverse plurality regime (erratic_whipsaw=0.48 < 0.50, but wins argmax and exceeds 0.30).
        expect(
          evalV60(side, admission, {
            chartIdentifiable: 0.92,
            regimeProbs: {
              orderly_directional: 0.05,
              tight_compression: 0.47,
              erratic_whipsaw: 0.48,
              climactic_exhaustion: 0,
            },
          }),
        ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })
      }

      // Net-adverse VETO_ONLY (both core Nouls below 0.50, neutral scores, unidentifiable choices).
      expect(
        evalV60(side, 'VETO_ONLY', {
          catalyst: 0.35,
          excursion: 0.35,
          chartIdentifiable: 0.5,
          vwapIdentifiable: 0.5,
          scoreProbs: { '0': 0, '1': 0.1, '2': 0.8, '3': 0.1, '4': 0 },
          scoreConf: 0.9,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: 'THESIS_UNSUPPORTED' })
    })

    test('penalizes spurious high confidence on flat/spread Scores and favors clean HIGH_CONVICTION over high-red-flag CAUTIOUS_STANDARD', () => {
      // Uniform distribution with spurious reported confidence = 0.99 must be rejected, not rewarded.
      expect(
        evalV60(side, 'CONVICTION', {
          convictionProbs: { '0': 0.2, '1': 0.2, '2': 0.2, '3': 0.2, '4': 0.2 },
          convictionConf: 0.99,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: 'BIMODAL_SCORE_RISK' })

      // Spread score {0:0, 1:0, 2:0.2, 3:0.4, 4:0.4} with spurious conf=0.99 must NOT beat concentrated {0:0, 1:0, 2:0.05, 3:0.85, 4:0.10} with honest conf=0.80.
      const spreadSpurious = evalV60(side, 'CONVICTION', {
        scoreProbs: { '0': 0, '1': 0, '2': 0.2, '3': 0.4, '4': 0.4 },
        scoreConf: 0.99,
      })
      const concentratedHonest = evalV60(side, 'CONVICTION', {
        scoreProbs: { '0': 0, '1': 0, '2': 0.05, '3': 0.85, '4': 0.1 },
        scoreConf: 0.8,
      })
      expect(spreadSpurious.admitted).toBe(true)
      expect(concentratedHonest.admitted).toBe(true)
      expect(concentratedHonest.compositeQualityMicros).toBeGreaterThan(spreadSpurious.compositeQualityMicros)

      // Clean HIGH_CONVICTION must strictly beat high-red-flag CAUTIOUS_STANDARD even when both are admitted.
      const strongBase: ResponseOverrides = {
        scoreProbs: { '0': 0, '1': 0, '2': 0, '3': 0.1, '4': 0.9 },
        scoreConf: 0.95,
        regimeProbs: {
          orderly_directional: 1,
          tight_compression: 0,
          erratic_whipsaw: 0,
          climactic_exhaustion: 0,
        },
        vwapProbs: { aligned_favorable: 1, aligned_adverse: 0, pinned_neutral: 0, slicing_whipsaw: 0 },
      }
      const cleanHigh = evalV60(side, 'CONVICTION', {
        ...strongBase,
        catalyst: 0.85,
        excursion: 0.85,
        exhaustionChase: 0.05,
        adverseReversal: 0.05,
        brokenTape: 0.05,
      })
      const redFlagCautious = evalV60(side, 'CONVICTION', {
        ...strongBase,
        catalyst: 0.98,
        excursion: 0.98,
        exhaustionChase: 0.45,
        adverseReversal: 0.05,
        brokenTape: 0.05,
      })
      expect(cleanHigh.admitted).toBe(true)
      expect(cleanHigh.tier).toBe('HIGH_CONVICTION')
      expect(redFlagCautious.admitted).toBe(true)
      expect(redFlagCautious.tier).toBe('CAUTIOUS_STANDARD')
      expect(cleanHigh.compositeQualityMicros).toBeGreaterThan(redFlagCautious.compositeQualityMicros)
    })
  })

  for (const [label, featureFlags] of [
    ['1x', OBSERVED_1X_FLAGS],
    ['3x', OBSERVED_3X_FLAGS],
  ] as const) {
    test.each(['LONG', 'SHORT'] as const)(
      `end-to-end P2 ranking enforces calibrated score, red-flag monotonicity, and flat rejection on %s (${label})`,
      async (side) => {
        const short = side === 'SHORT'
        const fixture = makeScaleFixture({
          minute: 60,
          decliningP2: short,
          shortAllowed: short,
          buyingPowerMicros: short ? '160000000' : '110000000',
        })
        const [first, second, etf] = p2Orders(fixture, featureFlags)
        const expectedSide = short ? 'SELL' : 'BUY'

        // 1) Concentrated honest peer beats spread candidate with spurious reported confidence = 0.99.
        const spreadVsHonest = await buildBatchResultForFixture(fixture, featureFlags, {
          responseFor: (symbol, req) => {
            if (symbol === first!.symbol) {
              return makeResponse(req, {
                scoreProbs: { '0': 0, '1': 0, '2': 0.2, '3': 0.4, '4': 0.4 },
                scoreConf: 0.99,
              })
            }
            if (symbol === second!.symbol) {
              return makeResponse(req, {
                scoreProbs: { '0': 0, '1': 0, '2': 0.05, '3': 0.85, '4': 0.1 },
                scoreConf: 0.8,
              })
            }
            return makeResponse(req, { catalyst: 0.4, excursion: 0.4 })
          },
        })
        const spreadEvidence = Result.getOrThrow(
          prepareJevDecisionEvidence(spreadVsHonest.prepared, spreadVsHonest.batchResult, spreadVsHonest.decidedAt),
        )
        const spreadTarget = Result.getOrThrow(decideJevEntry(spreadEvidence, { featureFlags }))
        expect(spreadTarget.selectedSymbols).toEqual([second!.symbol])
        const spreadPricing = fixture.makePricingSnapshot([second!.symbol], spreadTarget.decidedAt)
        const spreadCompiled = Result.getOrThrow(
          compileJevEntry(spreadTarget, fixture.snapshot, spreadPricing, { featureFlags }),
        )
        const spreadDoc = await buildAndDecodeExecutionDoc(fixture, spreadCompiled)
        expect(spreadDoc.dispatchable).toBe(true)
        expect(spreadDoc.deltaRisk.map((r) => r.evaluation.decision.outcome)).toEqual([RiskOutcome.Approved])
        expect(spreadDoc.targetPlan.intentTargets.map((t) => [t.symbol, t.side, t.quantityAtoms])).toEqual([
          [second!.symbol, expectedSide, quantityScale.toString()],
        ])

        // 2) Clean HIGH_CONVICTION beats admitted high-red-flag CAUTIOUS_STANDARD.
        const strongBase: ResponseOverrides = {
          scoreProbs: { '0': 0, '1': 0, '2': 0, '3': 0.1, '4': 0.9 },
          scoreConf: 0.95,
          regimeProbs: {
            orderly_directional: 1,
            tight_compression: 0,
            erratic_whipsaw: 0,
            climactic_exhaustion: 0,
          },
          vwapProbs: { aligned_favorable: 1, aligned_adverse: 0, pinned_neutral: 0, slicing_whipsaw: 0 },
        }
        const rfRanking = await buildBatchResultForFixture(fixture, featureFlags, {
          responseFor: (symbol, req) => {
            if (symbol === first!.symbol) {
              return makeResponse(req, {
                ...strongBase,
                catalyst: 0.98,
                excursion: 0.98,
                exhaustionChase: 0.45,
                adverseReversal: 0.05,
                brokenTape: 0.05,
              })
            }
            if (symbol === etf!.symbol) {
              return makeResponse(req, {
                ...strongBase,
                catalyst: 0.85,
                excursion: 0.85,
                exhaustionChase: 0.05,
                adverseReversal: 0.05,
                brokenTape: 0.05,
              })
            }
            return makeResponse(req, { catalyst: 0.4, excursion: 0.4 })
          },
        })
        const rfEvidence = Result.getOrThrow(
          prepareJevDecisionEvidence(rfRanking.prepared, rfRanking.batchResult, rfRanking.decidedAt),
        )
        const rfTarget = Result.getOrThrow(decideJevEntry(rfEvidence, { featureFlags }))
        expect(rfTarget.selectedSymbols).toEqual([etf!.symbol])

        // 3) All flat/uninformative candidates produce zero selected symbols.
        const flatBatch = await buildBatchResultForFixture(fixture, featureFlags, {
          responseFor: (_symbol, req) =>
            makeResponse(req, {
              catalyst: 0.5,
              excursion: 0.5,
              chartIdentifiable: 0.5,
              vwapIdentifiable: 0.5,
              scoreProbs: { '0': 0, '1': 0.1, '2': 0.8, '3': 0.1, '4': 0 },
              scoreConf: 0.9,
            }),
        })
        const flatEvidence = Result.getOrThrow(
          prepareJevDecisionEvidence(flatBatch.prepared, flatBatch.batchResult, flatBatch.decidedAt),
        )
        const flatTarget = Result.getOrThrow(decideJevEntry(flatEvidence, { featureFlags }))
        expect(flatTarget.selectedSymbols).toEqual([])
      },
    )
  }

  test('preserves V59 legacy replay helpers, Tuesday low-catalyst pass, and all pinned policy hashes', () => {
    expect(shrinkV59ScoreToMicros(4, 0)).toBe(500_000n)
    expect(
      computeV59RegimeQualityMicros(1_000_000n, {
        orderly_directional: 0,
        tight_compression: 0,
        erratic_whipsaw: 1,
        climactic_exhaustion: 0,
      }),
    ).toBe(350_000n)
    expect(
      computeV59VwapQualityMicros(1_000_000n, {
        aligned_favorable: 0,
        aligned_adverse: 0,
        pinned_neutral: 1,
        slicing_whipsaw: 0,
      }),
    ).toBe(500_000n)

    const v59Req = Result.getOrThrow(
      buildV59XenonJevRequest({
        features: makeFeatures('F1_DIR_SEMI', 'LONG'),
        pngBase64: renderedChart.dataBase64,
        pngHash: renderedChart.pngHash,
        questionSet: 'v59',
      }),
    ).request
    for (const catalyst of [0.2, 0.09, 0.07, 0.06, 0.07]) {
      const dec = evaluateV59XenonJevFilter({
        protocol: candidateJevProtocolV59Document,
        admission: 'VETO_ONLY',
        request: v59Req,
        rawResponse: makeResponse(v59Req, { catalyst }),
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
      })
      expect(dec.admitted).toBe(true)
    }

    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(v60XenonJevPolicyHash).toMatch(/^[0-9a-f]{64}$/)
  })
})
