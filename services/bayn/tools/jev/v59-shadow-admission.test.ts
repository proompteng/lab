import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../../src/hash'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  makeJevBatchResult,
} from '../../src/jev/batch'
import { decideJevEntry } from '../../src/jev/decision'
import { JevFailure } from '../../src/jev/contract'
import { JevOutcome, makeJevEvaluationReceipt } from '../../src/jev/evidence'
import { flatJevPortfolioAt, nativeJevCycleDraft, nativeJevMarketInputs } from '../../src/jev/native.test-support'
import { makeJevObservation, ownJevObservation } from '../../src/jev/observation'
import { JevPurpose } from '../../src/jev/portfolio'
import { candidateJevProtocolV59Document } from '../../src/jev/protocol'
import { JevResolutionStatus, makeJevResolution } from '../../src/jev/resolution'
import { prepareJevTradingSignalBatch } from '../../src/jev/trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from '../../src/jev/v59-xenon-candidate-request'
import { v59SessionFixture } from '../../src/jev/v59-xenon-cutover.test-support'
import {
  V59_XENON_JEV_MODEL,
  V59_XENON_QUESTION_NAMES,
  V59_XENON_SCORE_LEVEL_KEYS,
  buildV59XenonJevRequest,
  evaluateV59XenonJevFilter,
  type V59XenonAnswer,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonOrderTag,
} from '../../src/jev/v59-xenon-jev-questions'
import { makeIntradayMomentumTestSnapshot } from '../../src/strategy/intraday-momentum/test-support'
import {
  planXenonProtectiveBracket,
  usdToNotionalMicros,
  type XenonPlannedEnterOrder,
} from '../../src/strategy/xenon-intraday-core/signals'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../../src/testing/streaming-market-fixture'
import {
  V59_SHADOW_ADMISSION_POLICY_ID,
  evaluateV59ShadowAdmission,
  replayV59ShadowReceiptStream,
  v59ShadowAdmissionPolicy,
  v59ShadowAdmissionPolicyHash,
  type V59ShadowRejectionReason,
} from './v59-shadow-admission'
import type { V59RejectionReason } from '../../src/jev/v59-xenon-jev-questions'

// Minimal valid 1x1 transparent PNG
const samplePngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const makeFeatures = (overrides?: Partial<XenonFeatureInputs>): XenonFeatureInputs => ({
  symbol: 'NVDA',
  tag: 'F1_DIR_SEMI',
  side: 'LONG',
  rawSignalValue: 55,
  atr10Bps: 240,
  volScale: 1.0,
  dvol10Usd: 800_000_000,
  tobUsd: 60_000,
  spreadBps: 1.2,
  wideRecovered: false,
  stopBps: 120,
  ...overrides,
})

const makeRequest = (overrides?: Partial<XenonFeatureInputs>): V59XenonJevRequest =>
  Result.getOrThrow(
    buildV59XenonJevRequest({
      features: makeFeatures(overrides),
      pngBase64: samplePngBase64,
    }),
  ).request

const argmaxKey = (probs: Readonly<Record<string, number>>): string =>
  Object.entries(probs).toSorted((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]![0]

const makeScore = (probs: Readonly<Record<string, number>>, confidence = 0.85): V59XenonAnswer => ({
  type: 'score',
  score: Number(V59_XENON_SCORE_LEVEL_KEYS.reduce((s, k) => s + Number(k) * (probs[k] ?? 0), 0).toFixed(4)),
  confidence,
  probabilities: probs,
})

const makeResponse = (
  request: V59XenonJevRequest,
  overrides?: {
    readonly catalyst?: number
    readonly excursion?: number
    readonly exhaustionChase?: number
    readonly adverseReversal?: number
    readonly brokenTape?: number
    readonly chartIdentifiable?: number
    readonly vwapIdentifiable?: number
    readonly regimeProbs?: Readonly<Record<string, number>>
    readonly vwapProbs?: Readonly<Record<string, number>>
    readonly convictionProbs?: Readonly<Record<string, number>>
    readonly corridorProbs?: Readonly<Record<string, number>>
    readonly tapeProbs?: Readonly<Record<string, number>>
    readonly model?: string
  },
): V59XenonJevResponse => {
  const defaultScore = { '0': 0.02, '1': 0.04, '2': 0.14, '3': 0.5, '4': 0.3 }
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
  const rawAnswers: Record<string, V59XenonAnswer> = {
    [V59_XENON_QUESTION_NAMES.chartIdentifiable]: { type: 'noul', noul: overrides?.chartIdentifiable ?? 0.92 },
    [V59_XENON_QUESTION_NAMES.tapeRegime]: {
      type: 'choice',
      choice: argmaxKey(rp),
      confidence: 0.88,
      probabilities: rp,
    },
    [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: { type: 'noul', noul: overrides?.vwapIdentifiable ?? 0.9 },
    [V59_XENON_QUESTION_NAMES.vwapPosture]: {
      type: 'choice',
      choice: argmaxKey(vp),
      confidence: 0.86,
      probabilities: vp,
    },
    [V59_XENON_QUESTION_NAMES.catalystConfirmed]: { type: 'noul', noul: overrides?.catalyst ?? 0.55 },
    [V59_XENON_QUESTION_NAMES.favorableExcursion]: { type: 'noul', noul: overrides?.excursion ?? 0.55 },
    [V59_XENON_QUESTION_NAMES.exhaustionChase]: { type: 'noul', noul: overrides?.exhaustionChase ?? 0.1 },
    [V59_XENON_QUESTION_NAMES.adverseReversal]: { type: 'noul', noul: overrides?.adverseReversal ?? 0.08 },
    [V59_XENON_QUESTION_NAMES.brokenTape]: { type: 'noul', noul: overrides?.brokenTape ?? 0.06 },
    [V59_XENON_QUESTION_NAMES.directionalConviction]: makeScore(overrides?.convictionProbs ?? defaultScore),
    [V59_XENON_QUESTION_NAMES.corridorClarity]: makeScore(overrides?.corridorProbs ?? defaultScore),
    [V59_XENON_QUESTION_NAMES.tapeQuality]: makeScore(overrides?.tapeProbs ?? defaultScore),
  }
  const answers: Record<string, V59XenonAnswer> = {}
  for (const [name, answer] of Object.entries(rawAnswers)) {
    const q = request.questions[name]
    answers[name] =
      answer.type === 'score' && q?.type === 'score'
        ? { ...answer, legend: Object.fromEntries(q.criteria.map((criterion, idx) => [String(idx), criterion])) }
        : answer
  }
  return {
    model: (overrides?.model ?? V59_XENON_JEV_MODEL) as typeof V59_XENON_JEV_MODEL,
    answers,
    usage: { input_tokens: 1_100, output_tokens: 80 },
  }
}

const makeOrder = (
  symbol: string,
  tag: XenonOrderTag,
  side: XenonDirection,
  notionalUsd: number,
): XenonPlannedEnterOrder => {
  const bracketMicros = planXenonProtectiveBracket({
    symbol,
    side,
    refPriceMicros: 100_000_000n,
    stopBps: 120,
    entryLimitSlippageBps: 10,
    stopLimitSlippageBps: 50,
    safetyTakeProfitBps: 300,
  })
  if (bracketMicros === null) throw new Error(`Failed to build bracket for ${symbol}`)
  return {
    action: 'ENTER',
    symbol,
    side,
    notionalUsd,
    notionalMicros: usdToNotionalMicros(notionalUsd),
    stopPrice: Number(bracketMicros.stopPriceMicros) / 1_000_000,
    maxHoldMinutes: 119,
    tag,
    bracketMicros,
  }
}

describe('v59 shadow admission policy (DISTRIBUTION_GUARD)', () => {
  test('policy metadata is strictly shadow-only with a deterministic canonical hash', () => {
    expect(V59_SHADOW_ADMISSION_POLICY_ID).toBe('DISTRIBUTION_GUARD')
    expect(v59ShadowAdmissionPolicy.mode).toBe('SHADOW_ONLY')
    expect(v59ShadowAdmissionPolicy.grantsLiveCapitalAuthority).toBe(false)
    expect(v59ShadowAdmissionPolicy.protocolSchemaVersion).toBe('bayn.jev.protocol.v59')
    expect(v59ShadowAdmissionPolicyHash).toMatch(/^[0-9a-f]{64}$/)
  })

  test('regression: catches all 7 poor-entry distribution signals that VETO_ONLY admits in the excursion middle band', () => {
    const req = makeRequest({ symbol: 'NVDA', tag: 'F1_DIR_SEMI', side: 'LONG' })
    const cases: readonly {
      readonly name: string
      readonly expectedReason: V59ShadowRejectionReason
      readonly overrides: Parameters<typeof makeResponse>[1]
    }[] = [
      {
        name: 'compound red-flag noisy-OR >= 0.70 across 2 elevated flags',
        expectedReason: 'COMPOUND_RED_FLAG_RISK',
        overrides: { exhaustionChase: 0.5, adverseReversal: 0.5, brokenTape: 0.1 },
      },
      {
        name: 'hostile tape regime (whipsaw + exhaustion >= 0.65) with readable chart',
        expectedReason: 'HOSTILE_TAPE_REGIME',
        overrides: {
          chartIdentifiable: 0.85,
          regimeProbs: {
            orderly_directional: 0.2,
            tight_compression: 0.1,
            erratic_whipsaw: 0.4,
            climactic_exhaustion: 0.3,
          },
        },
      },
      {
        name: 'hostile VWAP posture (adverse + slicing >= 0.65) for directional core',
        expectedReason: 'HOSTILE_VWAP_POSTURE',
        overrides: {
          vwapIdentifiable: 0.85,
          vwapProbs: {
            aligned_favorable: 0.15,
            aligned_adverse: 0.4,
            pinned_neutral: 0.15,
            slicing_whipsaw: 0.3,
          },
        },
      },
      {
        name: 'catalyst <= 0.30 unsupported thesis for non-hedge leg',
        expectedReason: 'THESIS_UNSUPPORTED',
        overrides: { catalyst: 0.25, excursion: 0.55 },
      },
      {
        name: 'unimodal severe score level-0 floor P(0) >= 0.30',
        expectedReason: 'SEVERE_SCORE_FLOOR',
        overrides: {
          convictionProbs: { '0': 0.32, '1': 0.05, '2': 0.53, '3': 0.05, '4': 0.05 },
        },
      },
      {
        name: 'unimodal poor score majority P(0)+P(1) >= 0.50',
        expectedReason: 'POOR_SCORE_MAJORITY',
        overrides: {
          corridorProbs: { '0': 0.15, '1': 0.4, '2': 0.35, '3': 0.05, '4': 0.05 },
        },
      },
      {
        name: 'corroborated adverse score skew across 2 role-applicable scores',
        expectedReason: 'CORROBORATED_SCORE_WEAKNESS',
        overrides: {
          convictionProbs: { '0': 0.1, '1': 0.26, '2': 0.44, '3': 0.15, '4': 0.05 },
          tapeProbs: { '0': 0.08, '1': 0.3, '2': 0.42, '3': 0.15, '4': 0.05 },
        },
      },
    ]

    for (const c of cases) {
      const resp = makeResponse(req, { excursion: 0.55, ...c.overrides })
      const veto = evaluateV59XenonJevFilter({
        admission: 'VETO_ONLY',
        request: req,
        rawResponse: resp,
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
      })
      const shadow = evaluateV59ShadowAdmission({
        request: req,
        rawResponse: resp,
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
      })
      expect(veto.admitted).toBe(true)
      expect(shadow.admitted).toBe(false)
      expect(shadow.rejectionReason).toBe(c.expectedReason)
      expect(shadow.vetoOnlyAdmitted).toBe(true)
      expect(shadow.vetoOnlyRejectionReason).toBeNull()
    }
  })

  test('preserves middle-band coverage, symmetric abstention, unidentifiable Choice gating, single soft flag, and role exemptions', () => {
    const dirReq = makeRequest({ symbol: 'NVDA', tag: 'F1_DIR_SEMI', side: 'LONG' })

    // Clean middle-band (0.55/0.55) admitted by DISTRIBUTION_GUARD even though CONVICTION rejects
    const cleanMiddle = makeResponse(dirReq, { catalyst: 0.55, excursion: 0.55 })
    expect(
      evaluateV59XenonJevFilter({
        admission: 'CONVICTION',
        request: dirReq,
        rawResponse: cleanMiddle,
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
      }).admitted,
    ).toBe(false)
    expect(
      evaluateV59ShadowAdmission({
        request: dirReq,
        rawResponse: cleanMiddle,
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
      }).admitted,
    ).toBe(true)

    // Uniform/symmetric score distributions (lower === 0.40 === upper) preserve abstention
    const uniformScore = { '0': 0.2, '1': 0.2, '2': 0.2, '3': 0.2, '4': 0.2 }
    const symmetric = makeResponse(dirReq, {
      convictionProbs: uniformScore,
      corridorProbs: uniformScore,
      tapeProbs: uniformScore,
    })
    expect(
      evaluateV59ShadowAdmission({
        request: dirReq,
        rawResponse: symmetric,
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
      }).admitted,
    ).toBe(true)

    // Low companion identifiability suppresses hostile Choice rejections
    const unidentifiableChoices = makeResponse(dirReq, {
      chartIdentifiable: 0.5,
      vwapIdentifiable: 0.4,
      regimeProbs: {
        orderly_directional: 0.05,
        tight_compression: 0.05,
        erratic_whipsaw: 0.5,
        climactic_exhaustion: 0.4,
      },
      vwapProbs: {
        aligned_favorable: 0.05,
        aligned_adverse: 0.65,
        pinned_neutral: 0.05,
        slicing_whipsaw: 0.25,
      },
    })
    expect(
      evaluateV59ShadowAdmission({
        request: dirReq,
        rawResponse: unidentifiableChoices,
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
      }).admitted,
    ).toBe(true)

    // Single elevated red flag at 0.60 with others <= 0.30 does NOT trip COMPOUND_RED_FLAG_RISK
    const singleSoftFlag = makeResponse(dirReq, { exhaustionChase: 0.6, adverseReversal: 0.25, brokenTape: 0.25 })
    expect(
      evaluateV59ShadowAdmission({
        request: dirReq,
        rawResponse: singleSoftFlag,
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
      }).admitted,
    ).toBe(true)

    // COUNTER_HEDGE is protected from aligned_adverse VWAP, low catalyst, and level-1 conviction
    const hedgeReq = makeRequest({ symbol: 'AAPL', tag: 'F1_MEGA_HEDGE', side: 'SHORT' })
    const hedgeResp = makeResponse(hedgeReq, {
      catalyst: 0.2,
      excursion: 0.55,
      vwapProbs: {
        aligned_favorable: 0.1,
        aligned_adverse: 0.75,
        pinned_neutral: 0.1,
        slicing_whipsaw: 0.05,
      },
      convictionProbs: { '0': 0.1, '1': 0.5, '2': 0.3, '3': 0.05, '4': 0.05 },
    })
    expect(
      evaluateV59ShadowAdmission({
        request: hedgeReq,
        rawResponse: hedgeResp,
        symbol: 'AAPL',
        tag: 'F1_MEGA_HEDGE',
        side: 'SHORT',
      }).admitted,
    ).toBe(true)

    // COUNTER_HEDGE STILL rejects slicing_whipsaw >= 0.65 and severe P(0) >= 0.30
    const hedgeSlicing = makeResponse(hedgeReq, {
      vwapProbs: {
        aligned_favorable: 0.1,
        aligned_adverse: 0.15,
        pinned_neutral: 0.05,
        slicing_whipsaw: 0.7,
      },
    })
    expect(
      evaluateV59ShadowAdmission({
        request: hedgeReq,
        rawResponse: hedgeSlicing,
        symbol: 'AAPL',
        tag: 'F1_MEGA_HEDGE',
        side: 'SHORT',
      }).rejectionReason,
    ).toBe('HOSTILE_VWAP_POSTURE')

    const hedgeSevere0 = makeResponse(hedgeReq, {
      convictionProbs: { '0': 0.35, '1': 0.05, '2': 0.5, '3': 0.05, '4': 0.05 },
    })
    expect(
      evaluateV59ShadowAdmission({
        request: hedgeReq,
        rawResponse: hedgeSevere0,
        symbol: 'AAPL',
        tag: 'F1_MEGA_HEDGE',
        side: 'SHORT',
      }).rejectionReason,
    ).toBe('SEVERE_SCORE_FLOOR')

    // NEUTRAL_PAIR_LEG exempt from directional conviction majority, still rejects poor tape/corridor
    const pairReq = makeRequest({ symbol: 'AMD', tag: 'F3_W1A_L', side: 'LONG' })
    const pairSoftConv = makeResponse(pairReq, {
      convictionProbs: { '0': 0.1, '1': 0.5, '2': 0.3, '3': 0.05, '4': 0.05 },
    })
    expect(
      evaluateV59ShadowAdmission({
        request: pairReq,
        rawResponse: pairSoftConv,
        symbol: 'AMD',
        tag: 'F3_W1A_L',
        side: 'LONG',
      }).admitted,
    ).toBe(true)
    const pairBadTape = makeResponse(pairReq, {
      tapeProbs: { '0': 0.15, '1': 0.4, '2': 0.35, '3': 0.05, '4': 0.05 },
    })
    expect(
      evaluateV59ShadowAdmission({
        request: pairReq,
        rawResponse: pairBadTape,
        symbol: 'AMD',
        tag: 'F3_W1A_L',
        side: 'LONG',
      }).rejectionReason,
    ).toBe('POOR_SCORE_MAJORITY')
  })

  test('preserves every production hard veto and fails closed on invalid responses or mismatched metadata', () => {
    const req = makeRequest({ symbol: 'NVDA', tag: 'F1_DIR_SEMI', side: 'LONG' })
    const hardVetoes: readonly {
      readonly reason: V59RejectionReason
      readonly resp: unknown
    }[] = [
      { reason: 'RED_FLAG_VETO', resp: makeResponse(req, { exhaustionChase: 0.7 }) },
      { reason: 'UNREADABLE_CHART', resp: makeResponse(req, { chartIdentifiable: 0.3 }) },
      {
        reason: 'REGIME_EXHAUSTION',
        resp: makeResponse(req, {
          chartIdentifiable: 0.85,
          regimeProbs: {
            orderly_directional: 0.1,
            tight_compression: 0.1,
            erratic_whipsaw: 0.15,
            climactic_exhaustion: 0.65,
          },
        }),
      },
      {
        reason: 'BIMODAL_SCORE_RISK',
        resp: makeResponse(req, {
          convictionProbs: { '0': 0.3, '1': 0.1, '2': 0.05, '3': 0.25, '4': 0.3 },
        }),
      },
      { reason: 'FAIL_CLOSED_API_ERROR', resp: null },
      { reason: 'FAIL_CLOSED_API_ERROR', resp: makeResponse(req, { model: 'jev-1.14.0' }) },
    ]
    for (const hv of hardVetoes) {
      const shadow = evaluateV59ShadowAdmission({
        request: req,
        rawResponse: hv.resp,
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
      })
      expect(shadow.admitted).toBe(false)
      expect(shadow.rejectionReason).toBe(hv.reason)
      expect(shadow.vetoOnlyAdmitted).toBe(false)
      expect(shadow.vetoOnlyRejectionReason).toBe(hv.reason)
    }

    // Mismatched symbol/tag/side fails closed
    const valid = makeResponse(req)
    expect(
      evaluateV59ShadowAdmission({
        request: req,
        rawResponse: valid,
        symbol: 'AMD',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
      }).rejectionReason,
    ).toBe('FAIL_CLOSED_API_ERROR')
    expect(
      evaluateV59ShadowAdmission({
        request: req,
        rawResponse: valid,
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'SHORT',
      }).rejectionReason,
    ).toBe('FAIL_CLOSED_API_ERROR')
    expect(
      evaluateV59ShadowAdmission({
        request: req,
        rawResponse: valid,
        symbol: 'NVDA',
        tag: 'F1_MEGA_HEDGE',
        side: 'LONG',
      }).rejectionReason,
    ).toBe('FAIL_CLOSED_API_ERROR')
  })

  test('replayV59ShadowReceiptStream handles protocol mismatch, missing receipts, tampered hashes, and F1/F3 baskets', () => {
    const f1HedgeReq = makeRequest({ symbol: 'AAPL', tag: 'F1_MEGA_HEDGE', side: 'SHORT' })
    const f1Dir1Req = makeRequest({ symbol: 'NVDA', tag: 'F1_DIR_SEMI', side: 'LONG' })
    const f1Dir2Req = makeRequest({ symbol: 'INTC', tag: 'F1_DIR_SEMI', side: 'LONG' })
    const f3L1Req = makeRequest({ symbol: 'NVDA', tag: 'F3_W1A_L', side: 'LONG' })
    const f3L2Req = makeRequest({ symbol: 'AMD', tag: 'F3_W1A_L', side: 'LONG' })
    const f3S1Req = makeRequest({ symbol: 'META', tag: 'F3_W1A_S', side: 'SHORT' })
    const f3S2Req = makeRequest({ symbol: 'TSLA', tag: 'F3_W1A_S', side: 'SHORT' })

    const evalReqHash = Result.getOrThrow(canonicalHashV1Result(f1Dir1Req))
    const tamperedResp = makeResponse(f1Dir1Req)
    const evalReceiptBadHash = {
      outcome: {
        status: 'COMPLETED',
        completion: {
          handoff: {
            disposition: {
              status: 'READY',
              jevRequest: f1Dir1Req,
              jevRequestHash: evalReqHash,
            },
          },
          jev: {
            status: 'RECEIVED',
            inference: {
              response: tamperedResp,
              responseHash: '0'.repeat(64),
            },
          },
        },
      },
    }

    const summary = replayV59ShadowReceiptStream([
      // Non-v59 protocol MUST be excluded as PROTOCOL_MISMATCH
      {
        kind: 'candidate',
        id: 'legacy-v55',
        protocol: { schemaVersion: 'bayn.jev.protocol.v55' },
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
        request: f1Dir1Req,
        rawResponse: makeResponse(f1Dir1Req),
      },
      // Missing receipt preserved explicitly
      {
        kind: 'candidate',
        id: 'missing-1',
        protocol: { schemaVersion: 'bayn.jev.protocol.v59' },
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
        request: f1Dir1Req,
        rawResponse: null,
      },
      // Tampered evaluation_receipt hash fails closed
      {
        kind: 'evaluation_receipt',
        id: 'bad-hash',
        requestPayload: {
          requestId: 'req-bad-hash',
          symbol: 'NVDA',
          request: {
            protocol: { schemaVersion: 'bayn.jev.protocol.v59' },
            numericalState: {
              xenonCandidate: {
                schemaVersion: 'bayn.xenon-v59-candidate-context.v1',
                tag: 'F1_DIR_SEMI',
                side: 'LONG',
                stopBps: 120,
                entryPriceMicros: '100000000',
                stopPriceMicros: '98800000',
                lookbackStartMinute: 0,
                lookbackEndMinute: 1,
                originatingMinute: 1,
                signalMinute: 1,
                originatingBarCloseMicros: '100000000',
                visibleSessionVwap: [100],
                featureInputs: makeFeatures({ symbol: 'NVDA', tag: 'F1_DIR_SEMI', side: 'LONG' }),
              },
            },
          },
        },
        receiptPayload: evalReceiptBadHash,
      },
      // F1 basket: hedge passes, NVDA passes, INTC fails hostile VWAP -> hedge preserved & scaled, zero unhedged
      {
        kind: 'candidate',
        id: 'f1-hedge',
        basketId: 'f1-b1',
        protocol: { schemaVersion: 'bayn.jev.protocol.v59' },
        symbol: 'AAPL',
        tag: 'F1_MEGA_HEDGE',
        side: 'SHORT',
        request: f1HedgeReq,
        rawResponse: makeResponse(f1HedgeReq, { catalyst: 0.6, excursion: 0.6 }),
        order: makeOrder('AAPL', 'F1_MEGA_HEDGE', 'SHORT', 30_000),
        equityMicros: 93_005_280_000n,
      },
      {
        kind: 'candidate',
        id: 'f1-dir1',
        basketId: 'f1-b1',
        protocol: { schemaVersion: 'bayn.jev.protocol.v59' },
        symbol: 'NVDA',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
        request: f1Dir1Req,
        rawResponse: makeResponse(f1Dir1Req, { catalyst: 0.6, excursion: 0.6 }),
        order: makeOrder('NVDA', 'F1_DIR_SEMI', 'LONG', 30_000),
        equityMicros: 93_005_280_000n,
      },
      {
        kind: 'candidate',
        id: 'f1-dir2',
        basketId: 'f1-b1',
        protocol: { schemaVersion: 'bayn.jev.protocol.v59' },
        symbol: 'INTC',
        tag: 'F1_DIR_SEMI',
        side: 'LONG',
        request: f1Dir2Req,
        rawResponse: makeResponse(f1Dir2Req, {
          vwapIdentifiable: 0.9,
          vwapProbs: { aligned_favorable: 0.1, aligned_adverse: 0.7, pinned_neutral: 0.1, slicing_whipsaw: 0.1 },
        }),
        order: makeOrder('INTC', 'F1_DIR_SEMI', 'LONG', 30_000),
        equityMicros: 93_005_280_000n,
      },
      // F3_W1A 2L+2S: 1 short rejected by shadow -> paired down to 1L+1S (balanced, 1 excess long dropped)
      {
        kind: 'candidate',
        id: 'f3-l1',
        basketId: 'f3-b1',
        protocol: { schemaVersion: 'bayn.jev.protocol.v59' },
        symbol: 'NVDA',
        tag: 'F3_W1A_L',
        side: 'LONG',
        request: f3L1Req,
        rawResponse: makeResponse(f3L1Req, { catalyst: 0.65, excursion: 0.65 }),
        order: makeOrder('NVDA', 'F3_W1A_L', 'LONG', 20_000),
      },
      {
        kind: 'candidate',
        id: 'f3-l2',
        basketId: 'f3-b1',
        protocol: { schemaVersion: 'bayn.jev.protocol.v59' },
        symbol: 'AMD',
        tag: 'F3_W1A_L',
        side: 'LONG',
        request: f3L2Req,
        rawResponse: makeResponse(f3L2Req, { catalyst: 0.55, excursion: 0.55 }),
        order: makeOrder('AMD', 'F3_W1A_L', 'LONG', 20_000),
      },
      {
        kind: 'candidate',
        id: 'f3-s1',
        basketId: 'f3-b1',
        protocol: { schemaVersion: 'bayn.jev.protocol.v59' },
        symbol: 'META',
        tag: 'F3_W1A_S',
        side: 'SHORT',
        request: f3S1Req,
        rawResponse: makeResponse(f3S1Req, { catalyst: 0.6, excursion: 0.6 }),
        order: makeOrder('META', 'F3_W1A_S', 'SHORT', 20_000),
      },
      {
        kind: 'candidate',
        id: 'f3-s2',
        basketId: 'f3-b1',
        protocol: { schemaVersion: 'bayn.jev.protocol.v59' },
        symbol: 'TSLA',
        tag: 'F3_W1A_S',
        side: 'SHORT',
        request: f3S2Req,
        rawResponse: makeResponse(f3S2Req, {
          tapeProbs: { '0': 0.35, '1': 0.1, '2': 0.45, '3': 0.05, '4': 0.05 },
        }),
        order: makeOrder('TSLA', 'F3_W1A_S', 'SHORT', 20_000),
      },
    ])

    expect(summary.totalRecords).toBe(10)
    expect(summary.protocolMismatchCount).toBe(1)
    expect(summary.missingOrFailedCount).toBe(1)
    expect(summary.usableCount).toBe(7)
    expect(summary.basketsEvaluated).toBe(2)
    expect(summary.policies.vetoOnly.admitted).toBe(7)
    expect(summary.policies.distributionGuard.admitted).toBe(5)
    expect(summary.policies.conviction.admitted).toBe(0)
    expect(summary.pairedComparison.vetoOnlyAdmittedRejectedByShadow).toBe(2)
    expect(summary.pairedComparison.vetoOnlyRejectedAdmittedByShadow).toBe(0)
    expect(summary.policies.distributionGuard.unhedgedBasketsEmitted).toBe(0)
    expect(summary.policies.distributionGuard.basketAdmittedLegs).toBe(4) // 2 F1 + 2 F3
    expect(summary.policies.distributionGuard.basketDroppedByReason['VETO_UNPAIRED_F3_EXCESS_LONG']).toBe(1)
    expect(summary.items.find((i) => i.id === 'bad-hash')?.status).toBe('FAIL_CLOSED')
    // Must be cleanly JSON-serializable (no BigInt leakage)
    expect(() => JSON.stringify(summary)).not.toThrow()
  })

  test('replayV59ShadowReceiptStream supports decision_batch and preserves failed receipts', () => {
    const date = '2026-09-04'
    const open = Date.parse(`${date}T13:30:00Z`)
    const observedAt = new Date(open + 121_000).toISOString()
    const portfolio = Result.getOrThrow(flatJevPortfolioAt(observedAt))
    const account = portfolio.brokerState.account.accountId
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV59Document)
    const values = (n: number) => Object.fromEntries(query.candidateSymbols.map((s) => [s, n]))
    const raw = makeIntradayMomentumTestSnapshot(protocol, query, values(0.002), 100, values(1000))
    const { snapshot } = streamingFixtureFromRaw(
      { ...raw, bars: raw.bars.map((bar) => ({ ...bar, close: 100.2, volume: 5000 })) },
      query,
    )
    const draft = nativeJevCycleDraft(protocol, streamingFixtureRequest().calendar, account, 'a'.repeat(64))
    const obs = Result.getOrThrow(
      makeJevObservation({
        cycleId: draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        ...v59SessionFixture(query.candidateSymbols, account, observedAt, open, true),
      }),
    )
    const owned = Result.getOrThrow(ownJevObservation(obs.payload))
    const expiresAt = new Date(Date.parse(observedAt) + protocol.inferenceValidityMs).toISOString()
    const prepared = Result.getOrThrow(prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8))
    const requestedIndices = prepared.plan.candidates
      .map((c, idx) => (c.status === JevCandidatePlanStatus.Requested ? idx : -1))
      .filter((idx) => idx >= 0)
    expect(requestedIndices.length).toBeGreaterThanOrEqual(2)

    const candidates = prepared.plan.candidates.map((candidate, idx) => {
      if (candidate.status === JevCandidatePlanStatus.Excluded) {
        return { status: JevCandidateResultStatus.Excluded, symbol: candidate.symbol }
      }
      const req = candidate.request
      const startedAt = new Date(Date.parse(observedAt) + 10).toISOString()
      const completedAt = new Date(Date.parse(observedAt) + 100).toISOString()
      if (idx === requestedIndices[0]) {
        const failedReceipt = Result.getOrThrow(
          makeJevEvaluationReceipt(req, {
            schemaVersion: 'bayn.jev-evaluation-receipt.v3',
            requestId: req.requestId,
            startedAt,
            completedAt,
            outcome: { status: JevOutcome.Failed, failure: JevFailure.Timeout },
          }),
        )
        const resolution = Result.getOrThrow(
          makeJevResolution(req, failedReceipt, {
            schemaVersion: 'bayn.jev-evaluation-resolution.v1',
            requestId: req.requestId,
            status: JevResolutionStatus.Recorded,
            receiptHash: failedReceipt.receiptHash,
          }),
        )
        return {
          status: JevCandidateResultStatus.Resolved,
          symbol: candidate.symbol,
          requestId: req.requestId,
          receipt: failedReceipt,
          resolution,
        }
      }
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
      const v59Req = built.jevRequest as V59XenonJevRequest
      const handoffMaterial = {
        schemaVersion: 'bayn.entry-handoff.v6' as const,
        requestId: req.requestId,
        inputHash: req.requestHash,
        visualRequestHash: built.chartHash,
        recordedAt: startedAt,
        disposition: { status: 'READY' as const, jevRequest: v59Req, jevRequestHash: built.jevRequestHash },
      }
      const handoff = { ...handoffMaterial, handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)) }
      const v59Resp = makeResponse(v59Req, {
        catalyst: 0.55,
        excursion: 0.55,
        corridorProbs: { '0': 0.1, '1': 0.45, '2': 0.35, '3': 0.05, '4': 0.05 },
      })
      const jev = {
        status: 'RECEIVED' as const,
        inference: {
          requestHash: built.jevRequestHash,
          responseHash: Result.getOrThrow(canonicalHashV1Result(v59Resp)),
          startedAt,
          completedAt,
          response: v59Resp,
        },
      }
      const receipt = Result.getOrThrow(
        makeJevEvaluationReceipt(req, {
          schemaVersion: 'bayn.jev-evaluation-receipt.v3',
          requestId: req.requestId,
          startedAt,
          completedAt,
          outcome: { status: JevOutcome.Completed, completion: { handoff, completedAt, jev } },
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
      return {
        status: JevCandidateResultStatus.Resolved,
        symbol: candidate.symbol,
        requestId: req.requestId,
        receipt,
        resolution,
      }
    })
    const decidedAt = new Date(Date.parse(observedAt) + 200).toISOString()
    const batchResult = Result.getOrThrow(
      makeJevBatchResult(prepared.plan, {
        schemaVersion: 'bayn.jev-batch-result.v1',
        batchId: prepared.plan.batchId,
        completedAt: decidedAt,
        candidates,
      }),
    )
    const target = decideJevEntry({ observation: obs.payload, batchPlan: prepared.plan, batchResult, decidedAt })
    // Production fails closed when a basket candidate has a failed receipt.
    expect(Result.isFailure(target)).toBe(true)

    const replay = replayV59ShadowReceiptStream([
      {
        kind: 'decision_batch',
        cycleId: draft.identity.cycleId,
        decidedAt,
        observation: obs.payload,
        batchPlan: prepared.plan,
        batchResult,
      },
    ])
    expect(replay.basketsEvaluated).toBe(1)
    expect(replay.missingOrFailedCount).toBe(1)
    expect(replay.usableCount).toBe(requestedIndices.length - 1)
    expect(replay.policies.vetoOnly.admitted).toBe(requestedIndices.length - 1)
    expect(replay.policies.distributionGuard.admitted).toBe(0)
    expect(replay.policies.distributionGuard.rejectionsByReason['POOR_SCORE_MAJORITY']).toBe(
      requestedIndices.length - 1,
    )
    expect(replay.policies.distributionGuard.unhedgedBasketsEmitted).toBe(0)
  })
})
