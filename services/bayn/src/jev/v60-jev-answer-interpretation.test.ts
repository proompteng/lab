import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { RiskOutcome } from '../execution/contracts'
import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevCandidateResultStatus, makeJevBatchResult } from './batch'
import { decideJevEntry, selectJevEntryCandidates } from './decision'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document, decodeJevProtocol } from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { compileJevEntry } from './runtime'
import { prepareJevTradingSignalBatch } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  V59_XENON_JEV_MODEL,
  V59_XENON_QUESTION_NAMES,
  V59_XENON_SCORE_LEVEL_KEYS,
  buildV59XenonJevRequest,
  computeChoiceConfidenceMicros,
  computeNoulConfidenceMicros,
  computeScoreConfidenceMicros,
  decodeV59JevResponse,
  evaluateV59XenonJevFilter,
  hasTiedChoiceTopProbabilities,
  type V59XenonAnswer,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonOrderTag,
} from './v59-xenon-jev-questions'
import { resolveV59XenonFilterInterpretation } from './xenon-basket'
import { buildAndDecodeExecutionDoc, makeScaleFixture, TRIPLE_RISK_FLAGS } from './xenon-risk.test-support'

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

const makeScoreAnswer = (probs: Readonly<Record<string, number>>, confidence = 0.85): V59XenonAnswer => ({
  type: 'score',
  score: Number(V59_XENON_SCORE_LEVEL_KEYS.reduce((s, k) => s + Number(k) * (probs[k] ?? 0), 0).toFixed(4)),
  confidence,
  probabilities: probs,
})

const argmaxKey = (probs: Readonly<Record<string, number>>): string =>
  Object.entries(probs).reduce((best, cur) => (cur[1] > best[1] ? cur : best))[0]

const makeResponse = (
  request: V59XenonJevRequest,
  overrides?: {
    catalyst?: number
    excursion?: number
    exhaustionChase?: number
    adverseReversal?: number
    brokenTape?: number
    chartIdentifiable?: number
    vwapIdentifiable?: number
    regimeProbs?: Readonly<Record<string, number>>
    regimeConf?: number
    vwapProbs?: Readonly<Record<string, number>>
    vwapConf?: number
    scoreProbs?: Readonly<Record<string, number>>
    convictionProbs?: Readonly<Record<string, number>>
    corridorProbs?: Readonly<Record<string, number>>
    tapeProbs?: Readonly<Record<string, number>>
    scoreConf?: number
    convictionConf?: number
    corridorConf?: number
    tapeConf?: number
    model?: string
  },
): V59XenonJevResponse => {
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
      choice: argmaxKey(rp),
      confidence: overrides?.regimeConf ?? 0.88,
      probabilities: rp,
    },
    [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: { type: 'noul', noul: overrides?.vwapIdentifiable ?? 0.9 },
    [V59_XENON_QUESTION_NAMES.vwapPosture]: {
      type: 'choice',
      choice: argmaxKey(vp),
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
    model: (overrides?.model ?? V59_XENON_JEV_MODEL) as typeof V59_XENON_JEV_MODEL,
    answers,
    usage: { input_tokens: 1_100, output_tokens: 80 },
  }
}

const buildCustomBatch = async (
  fixture: ReturnType<typeof makeScaleFixture>,
  respond: (symbol: string, request: V59XenonJevRequest) => unknown,
  featureFlags?: ReturnType<typeof resolveBaynFeatureFlagsOverride>,
) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  const prepared = Result.getOrThrow(
    prepareJevTradingSignalBatch(
      fixture.owned,
      expiresAt,
      JevBatchPlanVersion.V8,
      featureFlags === undefined ? undefined : { featureFlags },
    ),
  )
  const { plan } = prepared
  const startedMs = Date.parse(fixture.observedAt)
  const candidates = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startedMs)
      const out = []
      for (const candidate of plan.candidates) {
        if (candidate.status === JevCandidatePlanStatus.Excluded) {
          out.push({ status: JevCandidateResultStatus.Excluded as const, symbol: candidate.symbol })
          continue
        }
        const req = candidate.request
        const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
        const v59Req = built.jevRequest as V59XenonJevRequest
        const response = respond(candidate.symbol, v59Req)
        const startedAt = new Date(startedMs + 10).toISOString()
        const completedAt = new Date(startedMs + 150).toISOString()
        const handoffMaterial = {
          schemaVersion: 'bayn.entry-handoff.v6' as const,
          requestId: req.requestId,
          inputHash: req.requestHash,
          visualRequestHash: built.chartHash,
          recordedAt: new Date(startedMs + 20).toISOString(),
          disposition: {
            status: 'READY' as const,
            jevRequest: v59Req,
            jevRequestHash: built.jevRequestHash,
          },
        }
        const handoff = {
          ...handoffMaterial,
          handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)),
        }
        const jev = {
          status: 'RECEIVED' as const,
          inference: {
            requestHash: built.jevRequestHash,
            responseHash: Result.getOrThrow(canonicalHashV1Result(response)),
            startedAt: new Date(startedMs + 30).toISOString(),
            completedAt: new Date(startedMs + 130).toISOString(),
            response: response as V59XenonJevResponse,
          },
        }
        const receipt = Result.getOrThrow(
          makeJevEvaluationReceipt(req, {
            schemaVersion: 'bayn.jev-evaluation-receipt.v3',
            requestId: req.requestId,
            startedAt,
            completedAt,
            outcome: {
              status: JevOutcome.Completed,
              completion: { handoff, completedAt: new Date(startedMs + 140).toISOString(), jev },
            },
          }),
        )
        const resolution = Result.getOrThrow(
          makeJevResolution(req, receipt, {
            schemaVersion: 'bayn.jev-evaluation-resolution.v1',
            requestId: req.requestId,
            status: JevResolutionStatus.Recorded,
            receiptHash: receipt.receiptHash,
          }),
        )
        out.push({
          status: JevCandidateResultStatus.Resolved as const,
          symbol: candidate.symbol,
          requestId: req.requestId,
          receipt,
          resolution,
        })
      }
      return out
    }).pipe(Effect.provide(TestClock.layer())),
  )
  const completedAt = new Date(startedMs + 200).toISOString()
  const decidedAt = new Date(startedMs + 210).toISOString()
  const batchResult = Result.getOrThrow(
    makeJevBatchResult(plan, {
      schemaVersion: 'bayn.jev-batch-result.v1',
      batchId: plan.batchId,
      completedAt,
      candidates,
    }),
  )
  return { plan, batchResult, decidedAt }
}

const builtRequest = Result.getOrThrow(
  buildV59XenonJevRequest({
    features: makeFeatures(),
    pngBase64: renderedChart.dataBase64,
    pngHash: renderedChart.pngHash,
  }),
).request

describe('exact TypeSafe confidence formulas and tie detection', () => {
  test('matches TypeSafe confidence.md formulas for Noul, Choice, and 5-level Score', () => {
    expect(computeNoulConfidenceMicros(500_000n)).toBe(0n)
    expect(computeNoulConfidenceMicros(300_000n)).toBe(400_000n)
    expect(computeNoulConfidenceMicros(700_000n)).toBe(400_000n)
    expect(computeNoulConfidenceMicros(0n)).toBe(1_000_000n)
    expect(computeNoulConfidenceMicros(1_000_000n)).toBe(1_000_000n)

    expect(computeChoiceConfidenceMicros({ a: 0.75, b: 0.25 })).toBe(500_000n)
    expect(computeChoiceConfidenceMicros({ a: 0.67, b: 0.2, c: 0.13 })).toBe(505_000n)
    expect(computeChoiceConfidenceMicros({ a: 0.25, b: 0.25, c: 0.25, d: 0.25 })).toBe(0n)
    expect(computeChoiceConfidenceMicros({ a: 0.7, b: 0.1, c: 0.1, d: 0.1 })).toBe(600_000n)
    expect(computeChoiceConfidenceMicros({ a: 1, b: 0, c: 0, d: 0 })).toBe(1_000_000n)
    expect(computeChoiceConfidenceMicros({ a: 0.48, b: 0.48, c: 0.02, d: 0.02 })).toBe(306_667n)

    expect(hasTiedChoiceTopProbabilities({ a: 0.45, b: 0.45, c: 0.05, d: 0.05 })).toBe(true)
    expect(hasTiedChoiceTopProbabilities({ a: 0.46, b: 0.44, c: 0.05, d: 0.05 })).toBe(false)

    expect(computeScoreConfidenceMicros({ '0': 0.01, '1': 0.14, '2': 0.07, '3': 0.19, '4': 0.59 })).toBe(341_667n)
    expect(computeScoreConfidenceMicros({ '0': 0.5, '1': 0, '2': 0, '3': 0, '4': 0.5 })).toBe(0n)
    expect(computeScoreConfidenceMicros({ '0': 0, '1': 0, '2': 0.5, '3': 0.5, '4': 0 })).toBe(583_333n)
    expect(computeScoreConfidenceMicros({ '0': 0.2, '1': 0.2, '2': 0.2, '3': 0.2, '4': 0.2 })).toBe(0n)
    expect(computeScoreConfidenceMicros({ '0': 0.02, '1': 0.04, '2': 0.14, '3': 0.5, '4': 0.3 })).toBe(516_667n)
    expect(computeScoreConfidenceMicros({ '0': 0.4, '1': 0, '2': 0.4, '3': 0.2, '4': 0 })).toBe(0n)
  })
})

describe('V60_OBSERVED vs V59_LEGACY Tuesday catalyst regression', () => {
  test('rejects all 5 observed Tuesday catalyst scores under V60 PAPER while preserving V59 legacy replay', () => {
    const v59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
    const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
    expect(resolveV59XenonFilterInterpretation(v59)).toBe('V59_LEGACY')
    expect(resolveV59XenonFilterInterpretation(v60)).toBe('V60_OBSERVED')

    for (const catalyst of [0.2, 0.09, 0.07, 0.06, 0.07]) {
      const resp = makeResponse(builtRequest, { catalyst })
      for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
        const v60Dec = evaluateV59XenonJevFilter({
          interpretation: 'V60_OBSERVED',
          admission,
          request: builtRequest,
          rawResponse: resp,
          symbol: 'NVDA',
          tag: admission === 'VETO_ONLY' ? 'F1_DIR_SEMI' : 'P2_MID_SEMI',
          side: 'LONG',
        })
        expect(v60Dec.admitted).toBe(false)
        expect(v60Dec.rejectionReason).toBe('THESIS_UNSUPPORTED')
      }

      const v59Dec = evaluateV59XenonJevFilter({
        interpretation: 'V59_LEGACY',
        admission: 'VETO_ONLY',
        request: builtRequest,
        rawResponse: resp,
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
      })
      expect(v59Dec.admitted).toBe(true)
      expect(v59Dec.rejectionReason).toBeNull()
    }
  })
})

describe('all 12 keys positive/negative pair sensitivity under V60_OBSERVED', () => {
  const evalV60 = (admission: 'VETO_ONLY' | 'CONVICTION', overrides?: Parameters<typeof makeResponse>[1]) =>
    evaluateV59XenonJevFilter({
      interpretation: 'V60_OBSERVED',
      admission,
      request: builtRequest,
      rawResponse: makeResponse(builtRequest, overrides),
      symbol: 'NVDA',
      tag: admission === 'VETO_ONLY' ? 'F1_DIR_SEMI' : 'P2_MID_SEMI',
      side: 'LONG',
    })

  test('red-flag Nouls (keys 1-3) veto independently in both opening and rolling modes', () => {
    for (const key of ['exhaustionChase', 'adverseReversal', 'brokenTape'] as const) {
      for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
        expect(evalV60(admission, { [key]: 0.1 }).admitted).toBe(true)
        expect(evalV60(admission, { [key]: 0.75 })).toMatchObject({
          admitted: false,
          rejectionReason: 'RED_FLAG_VETO',
        })
      }
    }
  })

  test('chartIdentifiable (key 4) gates tapeRegime (key 5) as its companion Noul', () => {
    for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
      expect(
        evalV60(admission, {
          chartIdentifiable: 0.25,
          regimeProbs: {
            orderly_directional: 0.95,
            tight_compression: 0.02,
            erratic_whipsaw: 0.02,
            climactic_exhaustion: 0.01,
          },
        }),
      ).toMatchObject({ admitted: false, rejectionReason: 'UNREADABLE_CHART' })
      expect(
        evalV60(admission, {
          chartIdentifiable: 0.25,
          regimeProbs: {
            orderly_directional: 0.01,
            tight_compression: 0.02,
            erratic_whipsaw: 0.02,
            climactic_exhaustion: 0.95,
          },
        }),
      ).toMatchObject({ admitted: false, rejectionReason: 'UNREADABLE_CHART' })
    }

    expect(
      evalV60('CONVICTION', {
        chartIdentifiable: 0.5,
        regimeProbs: {
          orderly_directional: 0.01,
          tight_compression: 0.02,
          erratic_whipsaw: 0.02,
          climactic_exhaustion: 0.95,
        },
      }),
    ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })
  })

  test('tapeRegime (key 5) rejects exhaustion, whipsaw, split adverse, ties, and uniform while allowing split favorable', () => {
    for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
      expect(evalV60(admission).admitted).toBe(true)
      for (const regimeProbs of [
        { orderly_directional: 0.15, tight_compression: 0.1, erratic_whipsaw: 0.1, climactic_exhaustion: 0.65 },
        { orderly_directional: 0.12, tight_compression: 0.08, erratic_whipsaw: 0.72, climactic_exhaustion: 0.08 },
        { orderly_directional: 0.15, tight_compression: 0.1, erratic_whipsaw: 0.35, climactic_exhaustion: 0.4 },
      ]) {
        expect(evalV60(admission, { chartIdentifiable: 0.92, regimeProbs })).toMatchObject({
          admitted: false,
          rejectionReason: 'REGIME_EXHAUSTION',
        })
      }
      expect(
        evalV60(admission, {
          chartIdentifiable: 0.92,
          regimeProbs: {
            orderly_directional: 0.25,
            tight_compression: 0.25,
            erratic_whipsaw: 0.25,
            climactic_exhaustion: 0.25,
          },
        }),
      ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })
    }

    expect(
      evalV60('CONVICTION', {
        chartIdentifiable: 0.92,
        regimeProbs: {
          orderly_directional: 0.45,
          tight_compression: 0.05,
          erratic_whipsaw: 0.05,
          climactic_exhaustion: 0.45,
        },
      }),
    ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })

    expect(
      evalV60('CONVICTION', {
        chartIdentifiable: 0.92,
        regimeProbs: {
          orderly_directional: 0.48,
          tight_compression: 0.48,
          erratic_whipsaw: 0.02,
          climactic_exhaustion: 0.02,
        },
        regimeConf: 0.31,
      }).admitted,
    ).toBe(true)
  })

  test('vwapIdentifiable (key 6) gates vwapPosture (key 7) for both rejection and composite boost', () => {
    for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
      expect(evalV60(admission).admitted).toBe(true)
      for (const vwapProbs of [
        { aligned_favorable: 0.1, aligned_adverse: 0.75, pinned_neutral: 0.08, slicing_whipsaw: 0.07 },
        { aligned_favorable: 0.1, aligned_adverse: 0.07, pinned_neutral: 0.08, slicing_whipsaw: 0.75 },
        { aligned_favorable: 0.15, aligned_adverse: 0.4, pinned_neutral: 0.1, slicing_whipsaw: 0.35 },
      ]) {
        expect(evalV60(admission, { vwapIdentifiable: 0.9, vwapProbs })).toMatchObject({
          admitted: false,
          rejectionReason: 'THESIS_UNSUPPORTED',
        })
      }
      expect(
        evalV60(admission, {
          vwapIdentifiable: 0.9,
          vwapProbs: { aligned_favorable: 0.25, aligned_adverse: 0.25, pinned_neutral: 0.25, slicing_whipsaw: 0.25 },
        }),
      ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })
    }

    expect(
      evalV60('CONVICTION', {
        vwapIdentifiable: 0.9,
        vwapProbs: { aligned_favorable: 0.45, aligned_adverse: 0.45, pinned_neutral: 0.05, slicing_whipsaw: 0.05 },
      }),
    ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })

    const ignoredAdverse = evalV60('CONVICTION', {
      vwapIdentifiable: 0.2,
      vwapProbs: { aligned_favorable: 0.01, aligned_adverse: 0.95, pinned_neutral: 0.02, slicing_whipsaw: 0.02 },
    })
    expect(ignoredAdverse.admitted).toBe(true)

    const borderlineBase = {
      catalyst: 0.7,
      excursion: 0.7,
      scoreProbs: { '0': 0, '1': 0, '2': 0.8, '3': 0.2, '4': 0 },
      scoreConf: 0.9,
      vwapProbs: { aligned_favorable: 0.95, aligned_adverse: 0.02, pinned_neutral: 0.02, slicing_whipsaw: 0.01 },
      vwapConf: 0.86,
    }
    const vwapPresent = evalV60('CONVICTION', { ...borderlineBase, vwapIdentifiable: 0.9 })
    const vwapAbsent = evalV60('CONVICTION', { ...borderlineBase, vwapIdentifiable: 0.2 })
    expect(vwapPresent.admitted).toBe(true)
    expect(vwapAbsent.admitted).toBe(false)
    expect(vwapAbsent.rejectionReason).toBe('COMPOSITE_BELOW_FLOOR')
    expect(vwapAbsent.compositeQualityMicros).toBeLessThan(vwapPresent.compositeQualityMicros)
  })

  test('catalystConfirmed (key 8) and favorableExcursion (key 9) enforce Noul bands across both modes', () => {
    for (const key of ['catalyst', 'excursion'] as const) {
      for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
        expect(evalV60(admission, { [key]: 0.25 })).toMatchObject({
          admitted: false,
          rejectionReason: 'THESIS_UNSUPPORTED',
        })
      }
    }
    expect(evalV60('VETO_ONLY', { catalyst: 0.4, excursion: 0.45 }).admitted).toBe(true)
    expect(evalV60('CONVICTION', { catalyst: 0.4, excursion: 0.45 })).toMatchObject({
      admitted: false,
      rejectionReason: 'BOTH_CORE_UNCERTAIN',
    })
  })

  test('all three Scores (keys 10-12) reject terrible, extreme bimodal, spread-out spoofed, and low reported confidence', () => {
    const scoreKeys = [
      ['convictionProbs', 'convictionConf'],
      ['corridorProbs', 'corridorConf'],
      ['tapeProbs', 'tapeConf'],
    ] as const

    for (const [probKey, confKey] of scoreKeys) {
      for (const admission of ['VETO_ONLY', 'CONVICTION'] as const) {
        expect(
          evalV60(admission, { [probKey]: { '0': 0.02, '1': 0.04, '2': 0.14, '3': 0.5, '4': 0.3 } }).admitted,
        ).toBe(true)

        expect(evalV60(admission, { [probKey]: { '0': 0.85, '1': 0.1, '2': 0.05, '3': 0, '4': 0 } })).toMatchObject({
          admitted: false,
          rejectionReason: 'BIMODAL_SCORE_RISK',
        })

        expect(evalV60(admission, { [probKey]: { '0': 0.3, '1': 0, '2': 0.05, '3': 0, '4': 0.65 } })).toMatchObject({
          admitted: false,
          rejectionReason: 'BIMODAL_SCORE_RISK',
        })
      }

      expect(
        evalV60('CONVICTION', {
          [probKey]: { '0': 0.05, '1': 0.1, '2': 0.45, '3': 0.25, '4': 0.15 },
          [confKey]: 0.9,
        }),
      ).toMatchObject({ admitted: false, rejectionReason: 'MIDDLE_BAND_UNCERTAIN' })

      expect(evalV60('CONVICTION', { [confKey]: 0.25 })).toMatchObject({
        admitted: false,
        rejectionReason: 'MIDDLE_BAND_UNCERTAIN',
      })
    }
  })
})

describe('executable funding, receipt, hedge, and no-bypass validations', () => {
  test('V60 opening F1 enforces positive/negative catalyst sensitivity and STRICT_HEDGE_PRESERVING', async () => {
    const fixture = makeScaleFixture({ minute: 1, shortAllowed: true, trending: true, barVolume: 5_000 })
    const strong = await buildCustomBatch(fixture, (_sym, req) => makeResponse(req))
    const strongTarget = Result.getOrThrow(
      decideJevEntry({
        observation: fixture.observation.payload,
        batchPlan: strong.plan,
        batchResult: strong.batchResult,
        decidedAt: strong.decidedAt,
      }),
    )
    expect(strongTarget.selectedSymbols).toHaveLength(1)
    const strongPricing = fixture.makePricingSnapshot(
      strongTarget.selectedSymbols,
      new Date(Date.parse(strong.decidedAt) + 10).toISOString(),
    )
    const strongCompiled = Result.getOrThrow(compileJevEntry(strongTarget, fixture.snapshot, strongPricing))
    const strongDoc = await buildAndDecodeExecutionDoc(fixture, strongCompiled)
    expect(strongDoc.dispatchable).toBe(true)
    expect(strongDoc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)

    const hedgeSym = strongTarget.selectedSymbols[0]!
    const hedgeVeto = await buildCustomBatch(fixture, (sym, req) =>
      makeResponse(req, sym === hedgeSym ? { catalyst: 0.07 } : undefined),
    )
    const hedgeVetoTarget = Result.getOrThrow(
      decideJevEntry({
        observation: fixture.observation.payload,
        batchPlan: hedgeVeto.plan,
        batchResult: hedgeVeto.batchResult,
        decidedAt: hedgeVeto.decidedAt,
      }),
    )
    expect(hedgeVetoTarget.selectedSymbols).toEqual([])
    expect(hedgeVetoTarget.entryPlanRejections[hedgeSym]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')

    const dirSym = strong.plan.candidates.find(
      (c) => c.status === JevCandidatePlanStatus.Requested && c.symbol !== hedgeSym,
    )!.symbol
    const dirVeto = await buildCustomBatch(fixture, (sym, req) =>
      makeResponse(req, sym === dirSym ? { catalyst: 0.07 } : undefined),
    )
    const dirVetoTarget = Result.getOrThrow(
      decideJevEntry({
        observation: fixture.observation.payload,
        batchPlan: dirVeto.plan,
        batchResult: dirVeto.batchResult,
        decidedAt: dirVeto.decidedAt,
      }),
    )
    expect(dirVetoTarget.selectedSymbols).toEqual([hedgeSym])
    expect(dirVetoTarget.entryPlanRejections[dirSym]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    const scaledPricing = fixture.makePricingSnapshot(
      dirVetoTarget.selectedSymbols,
      new Date(Date.parse(dirVeto.decidedAt) + 10).toISOString(),
    )
    const scaledCompiled = Result.getOrThrow(compileJevEntry(dirVetoTarget, fixture.snapshot, scaledPricing))
    const scaledDoc = await buildAndDecodeExecutionDoc(fixture, scaledCompiled)
    expect(scaledDoc.dispatchable).toBe(true)
    expect(scaledDoc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    expect(BigInt(scaledDoc.targetPlan.intentTargets[0]!.quantityAtoms)).toBeLessThan(
      BigInt(strongDoc.targetPlan.intentTargets[0]!.quantityAtoms),
    )
  })

  test('V60 rolling P2 enforces pair sensitivity across baseline and observed+3x flags while ignoring absent VWAP', async () => {
    const bothFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true, xenonTripleRisk: true })
    for (const flags of [undefined, bothFlags]) {
      const fixture = makeScaleFixture({ minute: 90, shortAllowed: false, barVolume: 50_000 })
      const strong = await buildCustomBatch(fixture, (_sym, req) => makeResponse(req), flags)
      const opts = flags === undefined ? undefined : { featureFlags: flags }
      const strongTarget = Result.getOrThrow(
        decideJevEntry(
          {
            observation: fixture.observation.payload,
            batchPlan: strong.plan,
            batchResult: strong.batchResult,
            decidedAt: strong.decidedAt,
          },
          opts,
        ),
      )
      expect(strongTarget.selectedSymbols).toHaveLength(1)
      const leader = strongTarget.selectedSymbols[0]!
      const pricing = fixture.makePricingSnapshot(
        strongTarget.selectedSymbols,
        new Date(Date.parse(strong.decidedAt) + 10).toISOString(),
      )
      const compiled = Result.getOrThrow(compileJevEntry(strongTarget, fixture.snapshot, pricing, opts))
      const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
      expect(doc.dispatchable).toBe(true)
      expect(doc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)

      const absentVwap = await buildCustomBatch(
        fixture,
        (_sym, req) =>
          makeResponse(req, {
            vwapIdentifiable: 0.2,
            vwapProbs: { aligned_favorable: 0.01, aligned_adverse: 0.95, pinned_neutral: 0.02, slicing_whipsaw: 0.02 },
          }),
        flags,
      )
      const absentVwapTarget = Result.getOrThrow(
        decideJevEntry(
          {
            observation: fixture.observation.payload,
            batchPlan: absentVwap.plan,
            batchResult: absentVwap.batchResult,
            decidedAt: absentVwap.decidedAt,
          },
          opts,
        ),
      )
      expect(absentVwapTarget.selectedSymbols).toEqual([leader])
      const absentVwapPricing = fixture.makePricingSnapshot(
        absentVwapTarget.selectedSymbols,
        new Date(Date.parse(absentVwap.decidedAt) + 10).toISOString(),
      )
      const absentVwapCompiled = Result.getOrThrow(
        compileJevEntry(absentVwapTarget, fixture.snapshot, absentVwapPricing, opts),
      )
      const absentVwapDoc = await buildAndDecodeExecutionDoc(fixture, absentVwapCompiled)
      expect(absentVwapDoc.dispatchable).toBe(true)
      expect(absentVwapDoc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)

      for (const badOverrides of [
        {
          vwapIdentifiable: 0.9,
          vwapProbs: { aligned_favorable: 0.05, aligned_adverse: 0.85, pinned_neutral: 0.05, slicing_whipsaw: 0.05 },
        },
        { scoreProbs: { '0': 0.05, '1': 0.1, '2': 0.45, '3': 0.25, '4': 0.15 }, scoreConf: 0.9 },
        {
          chartIdentifiable: 0.92,
          regimeProbs: {
            orderly_directional: 0.45,
            tight_compression: 0.05,
            erratic_whipsaw: 0.05,
            climactic_exhaustion: 0.45,
          },
        },
        { catalyst: 0.09 },
      ]) {
        const bad = await buildCustomBatch(fixture, (_sym, req) => makeResponse(req, badOverrides), flags)
        const badTarget = Result.getOrThrow(
          decideJevEntry(
            {
              observation: fixture.observation.payload,
              batchPlan: bad.plan,
              batchResult: bad.batchResult,
              decidedAt: bad.decidedAt,
            },
            opts,
          ),
        )
        expect(badTarget.selectedSymbols).toEqual([])
        expect(badTarget.entryPlanRejections[leader]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
      }
    }
    expect(TRIPLE_RISK_FLAGS.xenonTripleRisk).toBe(true)
  })

  test('fails closed with zero Jev bypass on missing, incomplete, wrong-model, contradictory, and tampered receipts', async () => {
    const missingKey = makeResponse(builtRequest)
    delete (missingKey.answers as Record<string, unknown>)[V59_XENON_QUESTION_NAMES.vwapPosture]

    const wrongChoiceBase = makeResponse(builtRequest)
    const wrongChoice = {
      ...wrongChoiceBase,
      answers: {
        ...wrongChoiceBase.answers,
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

    const wrongScoreBase = makeResponse(builtRequest)
    const wrongScore = {
      ...wrongScoreBase,
      answers: {
        ...wrongScoreBase.answers,
        [V59_XENON_QUESTION_NAMES.directionalConviction]: {
          type: 'score' as const,
          score: 0.1,
          confidence: 0.85,
          probabilities: { '0': 0.02, '1': 0.04, '2': 0.14, '3': 0.5, '4': 0.3 },
        },
      },
    }

    for (const payload of [missingKey, makeResponse(builtRequest, { model: 'jev-1.14.0' }), wrongChoice, wrongScore]) {
      expect(Result.isFailure(decodeV59JevResponse(builtRequest, payload))).toBe(true)
      expect(
        evaluateV59XenonJevFilter({
          interpretation: 'V60_OBSERVED',
          admission: 'CONVICTION',
          request: builtRequest,
          rawResponse: payload,
          symbol: 'NVDA',
          tag: 'P2_MID_SEMI',
          side: 'LONG',
        }),
      ).toMatchObject({ admitted: false, rejectionReason: 'FAIL_CLOSED_API_ERROR' })
    }

    const fixture = makeScaleFixture({ minute: 90, shortAllowed: false, barVolume: 50_000 })
    const batch = await buildCustomBatch(fixture, (_sym, req) => makeResponse(req))
    const noInf = Result.getOrThrow(
      selectJevEntryCandidates(
        fixture.owned.verified,
        [],
        batch.plan.candidates.map((c) => ({
          symbol: c.symbol,
          status: c.status,
          ...(c.status === JevCandidatePlanStatus.Excluded ? { reason: c.reason } : {}),
        })),
      ),
    )
    expect(noInf.selected).toEqual([])
    expect(Object.values(noInf.entryPlanRejections)).toContain('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')

    const tamperedResult = {
      ...batch.batchResult,
      candidates: batch.batchResult.candidates.map((c) => {
        if (c.status !== JevCandidateResultStatus.Resolved || c.receipt === null) return c
        const completion = c.receipt.outcome.status === JevOutcome.Completed ? c.receipt.outcome.completion : null
        if (completion === null || completion.jev.status !== 'RECEIVED') return c
        return {
          ...c,
          receipt: {
            ...c.receipt,
            outcome: {
              ...c.receipt.outcome,
              completion: {
                ...completion,
                jev: {
                  ...completion.jev,
                  inference: { ...completion.jev.inference, responseHash: '0'.repeat(64) },
                },
              },
            },
          },
        }
      }),
    }
    expect(
      Result.isFailure(
        decideJevEntry({
          observation: fixture.observation.payload,
          batchPlan: batch.plan,
          batchResult: tamperedResult as typeof batch.batchResult,
          decidedAt: batch.decidedAt,
        }),
      ),
    ).toBe(true)
  })

  test('V59 legacy protocol replay still admits Tuesday catalyst=0.07 under VETO_ONLY', async () => {
    const fixture = makeScaleFixture({
      protocolDocument: candidateJevProtocolV59Document,
      minute: 1,
      shortAllowed: true,
      trending: true,
      barVolume: 5_000,
    })
    const batch = await buildCustomBatch(fixture, (_sym, req) => makeV59Response(req, { catalyst: 0.07 }))
    const target = Result.getOrThrow(
      decideJevEntry({
        observation: fixture.observation.payload,
        batchPlan: batch.plan,
        batchResult: batch.batchResult,
        decidedAt: batch.decidedAt,
      }),
    )
    expect(target.selectedSymbols).toHaveLength(1)
  })
})
