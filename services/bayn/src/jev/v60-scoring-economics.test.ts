import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { RiskOutcome } from '../execution/contracts'
import { quantityScale } from '../quantity'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { decideJevEntry, prepareJevDecisionEvidence } from './decision'
import { entryCapacity } from './entry-capacity'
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
  decodeV59JevResponse,
  evaluateV59XenonJevFilter,
  reverseV59ChoiceOptions,
  shrinkV59ScoreToMicros,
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
import { selectFundedXenonBasket } from './xenon-basket'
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
  vwapProbs?: Readonly<Record<string, number>>
  scoreProbs?: Readonly<Record<string, number>>
  convictionProbs?: Readonly<Record<string, number>>
  corridorProbs?: Readonly<Record<string, number>>
  tapeProbs?: Readonly<Record<string, number>>
  scoreConf?: number
  convictionConf?: number
  corridorConf?: number
  tapeConf?: number
  omitLegend?: boolean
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
  const defaultConf = overrides?.scoreConf ?? 0.5167
  const rawAnswers: Record<string, V59XenonAnswer> = {
    [V59_XENON_QUESTION_NAMES.chartIdentifiable]: { type: 'noul', noul: overrides?.chartIdentifiable ?? 0.92 },
    [V59_XENON_QUESTION_NAMES.tapeRegime]: {
      type: 'choice',
      choice: argmaxKey(rp),
      confidence: 0.6267,
      probabilities: rp,
    },
    [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: { type: 'noul', noul: overrides?.vwapIdentifiable ?? 0.9 },
    [V59_XENON_QUESTION_NAMES.vwapPosture]: {
      type: 'choice',
      choice: argmaxKey(vp),
      confidence: 0.6,
      probabilities: vp,
    },
    [V59_XENON_QUESTION_NAMES.catalystConfirmed]: { type: 'noul', noul: overrides?.catalyst ?? 0.85 },
    [V59_XENON_QUESTION_NAMES.favorableExcursion]: { type: 'noul', noul: overrides?.excursion ?? 0.82 },
    [V59_XENON_QUESTION_NAMES.exhaustionChase]: { type: 'noul', noul: overrides?.exhaustionChase ?? 0.06 },
    [V59_XENON_QUESTION_NAMES.adverseReversal]: { type: 'noul', noul: overrides?.adverseReversal ?? 0.06 },
    [V59_XENON_QUESTION_NAMES.brokenTape]: { type: 'noul', noul: overrides?.brokenTape ?? 0.04 },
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
      overrides?.omitLegend !== true && answer.type === 'score' && q?.type === 'score'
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

describe('V60 Jev boundary integrity, controls, and policy preservation', () => {
  describe.each(['LONG', 'SHORT'] as const)('%s side binding, legend, and control cases', (side) => {
    const oppositeSide: XenonDirection = side === 'LONG' ? 'SHORT' : 'LONG'

    test('rejects mismatched symbol, opposite-side state, and opposite-side questions while allowing reversed choice order', () => {
      for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
        const tag: XenonOrderTag = admission === 'VETO_ONLY' ? 'F1_DIR_SEMI' : 'P2_MID_SEMI'
        const request = makeRequest(side, tag, 'NVDA')
        const oppositeRequest = makeRequest(oppositeSide, tag, 'NVDA')

        expect(evalV60(side, admission, undefined, { request, side: oppositeSide })).toMatchObject({
          admitted: false,
          rejectionReason: 'FAIL_CLOSED_API_ERROR',
          compositeQualityMicros: 0n,
        })
        expect(evalV60(side, admission, undefined, { request, symbol: 'AMD' })).toMatchObject({
          admitted: false,
          rejectionReason: 'FAIL_CLOSED_API_ERROR',
          compositeQualityMicros: 0n,
        })

        // State claims `side`, but questions were swapped from `oppositeSide`.
        const swappedQuestions: V59XenonJevRequest = {
          ...request,
          questions: oppositeRequest.questions,
        }
        expect(evalV60(side, admission, undefined, { request: swappedQuestions })).toMatchObject({
          admitted: false,
          rejectionReason: 'FAIL_CLOSED_API_ERROR',
          compositeQualityMicros: 0n,
        })

        // Option-order reversal for matching symbol/side must remain valid.
        const reversed = Result.getOrThrow(reverseV59ChoiceOptions(request)).request
        expect(evalV60(side, admission, undefined, { request: reversed }).admitted).toBe(true)
      }
    })

    test('rejects reversed or altered Score legend entries while accepting exact and omitted legends', () => {
      const request = makeRequest(side, 'P2_MID_SEMI', 'NVDA')
      const exact = makeResponse(request)
      const omitted = makeResponse(request, { omitLegend: true })
      expect(Result.isSuccess(decodeV59JevResponse(request, exact))).toBe(true)
      expect(Result.isSuccess(decodeV59JevResponse(request, omitted))).toBe(true)

      const scoreKey = V59_XENON_QUESTION_NAMES.directionalConviction
      const exactScore = exact.answers[scoreKey]!
      if (exactScore.type !== 'score' || exactScore.legend === undefined) {
        throw new Error('Expected score answer with legend')
      }

      const reversedLegend: V59XenonJevResponse = {
        ...exact,
        answers: {
          ...exact.answers,
          [scoreKey]: {
            ...exactScore,
            legend: {
              ...exactScore.legend,
              '0': exactScore.legend['4']!,
              '4': exactScore.legend['0']!,
            },
          },
        },
      }
      expect(Result.isFailure(decodeV59JevResponse(request, reversedLegend))).toBe(true)
      expect(
        evaluateV59XenonJevFilter({
          protocol: candidateJevProtocolV60Document,
          admission: 'CONVICTION',
          request,
          rawResponse: reversedLegend,
          symbol: 'NVDA',
          tag: 'P2_MID_SEMI',
          side,
        }),
      ).toMatchObject({
        admitted: false,
        rejectionReason: 'FAIL_CLOSED_API_ERROR',
        compositeQualityMicros: 0n,
      })

      const alteredLegend: V59XenonJevResponse = {
        ...exact,
        answers: {
          ...exact.answers,
          [scoreKey]: {
            ...exactScore,
            legend: {
              ...exactScore.legend,
              '2': { what: 'Forged criterion text', examples: ['Forged example'] },
            },
          },
        },
      }
      expect(Result.isFailure(decodeV59JevResponse(request, alteredLegend))).toBe(true)
      expect(
        evaluateV59XenonJevFilter({
          protocol: candidateJevProtocolV60Document,
          admission: 'VETO_ONLY',
          request,
          rawResponse: alteredLegend,
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side,
        }),
      ).toMatchObject({
        admitted: false,
        rejectionReason: 'FAIL_CLOSED_API_ERROR',
        compositeQualityMicros: 0n,
      })
    })

    test('control: admits diffuse Score with strong uncontradicted support and accepts both tied-mode TypeSafe confidences', () => {
      // Diffuse Score: P(0)+P(1) = 0.25 < 0.35, score = 2.40, TypeSafe score_confidence(m=2) = 1 - 1.1/1.2 = 0.0833.
      const diffuse = evalV60(side, 'CONVICTION', {
        catalyst: 0.85,
        excursion: 0.85,
        scoreProbs: { '0': 0.1, '1': 0.15, '2': 0.25, '3': 0.25, '4': 0.25 },
        scoreConf: 0.0833,
      })
      expect(diffuse.admitted).toBe(true)
      expect(diffuse.tier).toBe('HIGH_CONVICTION')

      // Tied-mode Score {0:0, 1:0, 2:0.2, 3:0.4, 4:0.4}: m=3 gives conf=0.50, m=4 gives conf=0.3333.
      const tiedModeProbs = { '0': 0, '1': 0, '2': 0.2, '3': 0.4, '4': 0.4 }
      const tiedModeHigh = evalV60(side, 'CONVICTION', { scoreProbs: tiedModeProbs, scoreConf: 0.5 })
      const tiedModeLow = evalV60(side, 'CONVICTION', { scoreProbs: tiedModeProbs, scoreConf: 0.3333 })
      const sharperPeer = evalV60(side, 'CONVICTION', {
        scoreProbs: { '0': 0, '1': 0, '2': 0.05, '3': 0.85, '4': 0.1 },
        scoreConf: 0.875,
      })
      expect(tiedModeHigh.admitted).toBe(true)
      expect(tiedModeLow.admitted).toBe(true)
      expect(sharperPeer.admitted).toBe(true)
      expect(sharperPeer.compositeQualityMicros).toBeGreaterThan(tiedModeHigh.compositeQualityMicros)
      expect(tiedModeHigh.compositeQualityMicros).toBeGreaterThan(tiedModeLow.compositeQualityMicros)
    })

    test('preserves current V60 contract across paired positive, flat, conflicting, and reversed evidence', () => {
      // Positive
      expect(evalV60(side, 'CONVICTION').admitted).toBe(true)
      expect(evalV60(side, 'VETO_ONLY').admitted).toBe(true)

      // Flat
      expect(evalV60(side, 'CONVICTION', { catalyst: 0.5, excursion: 0.5 })).toMatchObject({
        admitted: false,
        rejectionReason: 'BOTH_CORE_UNCERTAIN',
      })
      for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
        expect(
          evalV60(side, admission, {
            chartIdentifiable: 0.9,
            regimeProbs: {
              orderly_directional: 0.25,
              tight_compression: 0.25,
              erratic_whipsaw: 0.25,
              climactic_exhaustion: 0.25,
            },
          }),
        ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })
        expect(
          evalV60(side, admission, {
            vwapIdentifiable: 0.9,
            vwapProbs: {
              aligned_favorable: 0.25,
              aligned_adverse: 0.25,
              pinned_neutral: 0.25,
              slicing_whipsaw: 0.25,
            },
          }),
        ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })
      }

      // Conflicting
      for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
        expect(
          evalV60(side, admission, {
            convictionProbs: { '0': 0.2, '1': 0.15, '2': 0, '3': 0.05, '4': 0.6 },
          }),
        ).toMatchObject({ admitted: false, rejectionReason: 'BIMODAL_SCORE_RISK' })
        expect(
          evalV60(side, admission, {
            chartIdentifiable: 0.92,
            regimeProbs: {
              orderly_directional: 0.45,
              tight_compression: 0.05,
              erratic_whipsaw: 0.25,
              climactic_exhaustion: 0.25,
            },
          }),
        ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })
        expect(evalV60(side, admission, { adverseReversal: 0.75 })).toMatchObject({
          admitted: false,
          rejectionReason: 'RED_FLAG_VETO',
        })
      }

      // Reversed
      for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
        expect(evalV60(side, admission, { catalyst: 0.2 })).toMatchObject({
          admitted: false,
          rejectionReason: 'THESIS_UNSUPPORTED',
        })
        expect(evalV60(side, admission, { excursion: 0.2 })).toMatchObject({
          admitted: false,
          rejectionReason: 'THESIS_UNSUPPORTED',
        })
        expect(
          evalV60(side, admission, {
            vwapIdentifiable: 0.9,
            vwapProbs: {
              aligned_favorable: 0.1,
              aligned_adverse: 0.7,
              pinned_neutral: 0.1,
              slicing_whipsaw: 0.1,
            },
          }),
        ).toMatchObject({ admitted: false, rejectionReason: 'THESIS_UNSUPPORTED' })
      }
    })
  })

  for (const [label, featureFlags] of [
    ['1x', OBSERVED_1X_FLAGS],
    ['3x', OBSERVED_3X_FLAGS],
  ] as const) {
    test.each(['LONG', 'SHORT'] as const)(
      `end-to-end %s (${label}): diffuse-score control funds cleanly while wrong-side/symbol lookups are rejected`,
      async (side) => {
        const short = side === 'SHORT'
        const fixture = makeScaleFixture({
          minute: 60,
          decliningP2: short,
          shortAllowed: short,
          buyingPowerMicros: short ? '160000000' : '110000000',
          defaultRetBps: short ? -15 : 15,
          retBpsBySymbol: short ? { IWM: -25, QQQ: -55, AMD: -80, MSFT: -75 } : { IWM: 25, QQQ: 55, AMD: 80, MSFT: 75 },
        })
        const [first] = p2Orders(fixture, featureFlags)
        const expectedSide = short ? 'SELL' : 'BUY'

        // Diffuse Score with strong uncontradicted support still funds cleanly through PAPER risk.
        const diffuseBatch = await buildBatchResultForFixture(fixture, featureFlags, {
          responseFor: (symbol, req) =>
            symbol === first!.symbol
              ? makeResponse(req, {
                  catalyst: 0.85,
                  excursion: 0.85,
                  scoreProbs: { '0': 0.1, '1': 0.15, '2': 0.25, '3': 0.25, '4': 0.25 },
                  scoreConf: 0.0833,
                })
              : makeResponse(req, { catalyst: 0.4, excursion: 0.4 }),
        })
        const evidence = Result.getOrThrow(
          prepareJevDecisionEvidence(diffuseBatch.prepared, diffuseBatch.batchResult, diffuseBatch.decidedAt),
        )
        const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags }))
        expect(target.selectedSymbols).toEqual([first!.symbol])
        const pricing = fixture.makePricingSnapshot([first!.symbol], target.decidedAt)
        const compiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, pricing, { featureFlags }))
        const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
        expect(doc.dispatchable).toBe(true)
        expect(doc.deltaRisk.map((r) => r.evaluation.decision.outcome)).toEqual([RiskOutcome.Approved])
        expect(doc.targetPlan.intentTargets.map((t) => [t.symbol, t.side, t.quantityAtoms])).toEqual([
          [first!.symbol, expectedSide, quantityScale.toString()],
        ])

        // selectFundedXenonBasket rejects a lookup bound to the opposite side or another symbol.
        const plan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        const cap = entryCapacity(fixture.owned.verified, { featureFlags })!
        const oppositeSide: XenonDirection = short ? 'LONG' : 'SHORT'
        const badReq = makeRequest(oppositeSide, 'P2_MID_SEMI', first!.symbol)
        const badLookupBasket = Result.getOrThrow(
          selectFundedXenonBasket(
            fixture.owned.verified,
            cap,
            plan,
            (sym) => {
              if (sym === first!.symbol) return { request: badReq, rawResponse: makeResponse(badReq) }
              const req = diffuseBatch.requestsBySymbol.get(sym)
              const rawResponse = diffuseBatch.responsesBySymbol.get(sym)
              if (req === undefined || rawResponse === undefined) return undefined
              return { request: req, rawResponse }
            },
            { featureFlags },
          ),
        )
        expect(badLookupBasket.entryPlanRejections[first!.symbol]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
        expect(badLookupBasket.selected.map((s) => s.symbol)).not.toContain(first!.symbol)
      },
    )
  }

  test('preserves historical V59 replay semantics and all pinned policy hashes unchanged', () => {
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
    expect(v60EquityPolicyHash).toBe('7b1762223fa23046d62b62caa3d54688edcce2fe6e56acdc7a96abf3fd06db4e')
    expect(v60XenonJevPolicyHash).toMatch(/^[0-9a-f]{64}$/)
  })
})
