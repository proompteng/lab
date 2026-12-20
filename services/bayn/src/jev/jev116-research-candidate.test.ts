import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { Result } from 'effect'

import { shortEligibilityFixture } from '../execution/equity-short.test-support'
import { canonicalHashV1Result, sha256 } from '../hash'
import { makeNativeChartEvidence } from './chart-evidence'
import { candleProjection } from './chart-projection'
import { buildChartJevRequest, chartAssessmentsFromBoxes } from './chart-questions'
import { compositeQuestionNames } from './composite-scoring'
import { decodeJevResponse, jevModel, retainedJevModelV49, type JevResponse } from './contract'
import { entryCompletionFixture, entryEvaluationRequestFixture } from './entry-inference.test-support'
import { EntrySetup } from './entry-proposals'
import {
  buildJev116CandidateChartRequest,
  buildJev116CandidateEntryRequest,
  buildPermutedRegimeProbeRequest,
  buildProposalsFromAssessments,
  candidateRegimeIdentifiableName,
  checkRegimeOrderStability,
  evaluateJev116CandidateProposals,
  jev116ResearchCandidatePolicy,
  resolveFundedChartAssessmentsFromBoxes,
  rewardToRiskBucket,
  selectJev116CandidateEntries,
  speculativeContinuationQuestionName,
} from './jev116-research-candidate'
import { decodeJevProtocol, defaultJevProtocolDocument as v50, retainedJevProtocolV49Document as v49 } from './protocol'
import { equityMacroContext } from './v47-equity-policy'
import { runJev116CandidateBenchmark } from '../../tools/jev/jev116-candidate-benchmark'

const protocol = Result.getOrThrow(decodeJevProtocol(v50))
const neutralMacro = Result.getOrThrow(equityMacroContext([], '2026-12-18T15:30:00.000Z'))
const windowEndAt = '2026-12-18T16:00:00.000Z'

const make60Bars = (overrides: Readonly<Record<number, readonly [number, number, number, number]>>, base = 100) =>
  Array.from({ length: 60 }, (_, idx) => {
    const custom = overrides[idx]
    return {
      minuteBeforeWindowEnd: 60 - idx,
      open: custom ? custom[0] : base,
      high: custom ? custom[1] : base + 0.08,
      low: custom ? custom[2] : base - 0.08,
      close: custom ? custom[3] : base + 0.02,
      volume: 12_000,
    }
  })

const boxFor = (
  chart: ReturnType<typeof makeNativeChartEvidence> extends Result.Result<infer A, infer _> ? A : never,
  first: number,
  last = first,
) => {
  const projection = candleProjection(chart.bars)
  const slice = projection.bars.slice(first, last + 1)
  return {
    top: Math.max(0, (Math.min(...slice.map((b) => b.high)) - 1) / projection.height),
    bottom: Math.min(1, (Math.max(...slice.map((b) => b.low)) + 1) / projection.height),
    left: Math.max(0, (Math.min(...slice.map((b) => b.x)) - 1) / projection.width),
    right: Math.min(1, (Math.max(...slice.map((b) => b.x)) + 1) / projection.width),
  }
}

const stage1Response = (
  boxes: {
    readonly supportPresent: number
    readonly supportBox: ReturnType<typeof boxFor>
    readonly resistancePresent: number
    readonly resistanceBox: ReturnType<typeof boxFor>
    readonly basePresent: number
    readonly baseBox: ReturnType<typeof boxFor>
  },
  model: JevResponse['model'] = jevModel,
): JevResponse => ({
  model,
  answers: {
    support_present: { type: 'noul', noul: boxes.supportPresent },
    support_region: { type: 'box', box: boxes.supportBox, confidence: 0.91 },
    resistance_present: { type: 'noul', noul: boxes.resistancePresent },
    resistance_region: { type: 'box', box: boxes.resistanceBox, confidence: 0.92 },
    base_present: { type: 'noul', noul: boxes.basePresent },
    base_region: { type: 'box', box: boxes.baseBox, confidence: 0.9 },
  },
  usage: { input_tokens: 1800, output_tokens: 0 },
})

const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

describe('Jev 1.16 research candidate', () => {
  test('remains isolated with executionAuthority none and never mutates v49 or v50 hashes', () => {
    expect(jev116ResearchCandidatePolicy.researchOnly).toBe(true)
    expect(jev116ResearchCandidatePolicy.executionAuthority).toBe('none')
    expect(jev116ResearchCandidatePolicy.model).toBe('jev-1.16.0')
    expect(hash(v50)).toBe('7006b277beb1dca2375ca148f63a7b146e6eb26e8591567a19952603e4d7baaa')
    expect(hash(v49)).toBe('f798921adaf56442526402debbe3a72022e5f097d9c2af182b122f4b48f3ec94')
  })

  test('Stage-1 picks resistance shelf peak over lower shoulder (long SUPPORT_RECOVERY)', () => {
    const bars = make60Bars({
      20: [99.9, 100.05, 99.45, 99.95], // funded support
      38: [100.02, 100.04, 99.98, 100.01], // lower shoulder
      39: [100.01, 101.05, 99.98, 100.08], // defining peak
      59: [99.96, 100.06, 99.94, 100.01],
    })
    const chart = Result.getOrThrow(makeNativeChartEvidence({ symbol: 'AAPL', windowEndAt, bars }))
    const funding = {
      bidMicros: '100000000',
      askMicros: '100020000',
      capitalMicros: '92773000000',
      cryptoFeeTier: null,
      displayedBidQuantityAtoms: '500000000000',
    }
    const prepared = Result.getOrThrow(buildChartJevRequest({ chart, protocol, funding }))
    const resp = stage1Response({
      supportPresent: 0.92,
      supportBox: boxFor(chart, 20, 20),
      resistancePresent: 0.94,
      resistanceBox: boxFor(chart, 38, 39),
      basePresent: 0.1,
      baseBox: boxFor(chart, 10, 12),
    })

    const v50Assessed = Result.getOrThrow(chartAssessmentsFromBoxes({ chart, protocol, funding }, prepared, resp))
    const v50Props = Result.getOrThrow(
      buildProposalsFromAssessments({ chart, protocol, funding, macro: neutralMacro }, v50Assessed),
    )
    expect(v50Assessed.resistance.anchor).toMatchObject({ status: 'ASSESSED', barId: chart.bars[38]!.id })
    expect(v50Props).toHaveLength(0)

    const resolved = Result.getOrThrow(
      resolveFundedChartAssessmentsFromBoxes({ chart, protocol, funding, macro: neutralMacro }, prepared, resp),
    )
    const candProps = Result.getOrThrow(
      buildProposalsFromAssessments({ chart, protocol, funding, macro: neutralMacro }, resolved.assessments),
    )
    expect(resolved.assessments.resistance.anchor).toMatchObject({ status: 'ASSESSED', barId: chart.bars[39]!.id })
    expect(resolved.diagnostics.recoveredAnchors.resistance).toBe(true)
    expect(candProps).toHaveLength(1)
    expect(candProps[0]?.source.setup).toBe(EntrySetup.SupportRecovery)
  })

  test('Stage-1 recovers short RESISTANCE_REJECTION by selecting funded peak above ask+15bp', () => {
    const bars = make60Bars(
      {
        18: [119.95, 120.04, 119.0, 119.92], // funded short target
        35: [120.03, 120.08, 119.98, 120.02], // shoulder < 15bp above ask
        36: [120.02, 120.6, 119.94, 119.96], // peak >= 50bp above ask
        59: [120.04, 120.06, 119.95, 119.98],
      },
      120,
    )
    const chart = Result.getOrThrow(makeNativeChartEvidence({ symbol: 'MSFT', windowEndAt, bars }))
    const funding = {
      bidMicros: '120000000',
      askMicros: '120020000',
      capitalMicros: '92773000000',
      cryptoFeeTier: null,
      accountId: 'test-short',
      equityShortEligibility: shortEligibilityFixture('test-short', 'MSFT', windowEndAt),
      displayedBidQuantityAtoms: '500000000000',
    }
    const prepared = Result.getOrThrow(buildChartJevRequest({ chart, protocol, funding }))
    const resp = stage1Response({
      supportPresent: 0.91,
      supportBox: boxFor(chart, 18, 18),
      resistancePresent: 0.95,
      resistanceBox: boxFor(chart, 35, 36),
      basePresent: 0.1,
      baseBox: boxFor(chart, 10, 12),
    })

    const v50Assessed = Result.getOrThrow(chartAssessmentsFromBoxes({ chart, protocol, funding }, prepared, resp))
    expect(
      Result.getOrThrow(buildProposalsFromAssessments({ chart, protocol, funding, macro: neutralMacro }, v50Assessed)),
    ).toHaveLength(0)

    const resolved = Result.getOrThrow(
      resolveFundedChartAssessmentsFromBoxes({ chart, protocol, funding, macro: neutralMacro }, prepared, resp),
    )
    const candProps = Result.getOrThrow(
      buildProposalsFromAssessments({ chart, protocol, funding, macro: neutralMacro }, resolved.assessments),
    )
    expect(resolved.assessments.resistance.anchor).toMatchObject({ status: 'ASSESSED', barId: chart.bars[36]!.id })
    expect(candProps.some((p) => p.source.setup === 'RESISTANCE_REJECTION')).toBe(true)
  })

  test('Stage-1 clips newest breakout candle from base box rather than aborting consolidation', () => {
    const bars = make60Bars(
      {
        55: [99.75, 99.98, 99.15, 99.8],
        56: [99.8, 99.96, 99.18, 99.82],
        57: [99.82, 99.98, 99.2, 99.84],
        58: [99.84, 99.97, 99.19, 99.86],
        59: [99.95, 100.12, 99.93, 100.08],
      },
      99.8,
    )
    const chart = Result.getOrThrow(makeNativeChartEvidence({ symbol: 'NVDA', windowEndAt, bars }))
    const funding = {
      bidMicros: '100000000',
      askMicros: '100020000',
      capitalMicros: '92773000000',
      cryptoFeeTier: null,
      displayedBidQuantityAtoms: '500000000000',
    }
    const prepared = Result.getOrThrow(buildChartJevRequest({ chart, protocol, funding }))
    const resp = stage1Response({
      supportPresent: 0.1,
      supportBox: boxFor(chart, 10, 11),
      resistancePresent: 0.1,
      resistanceBox: boxFor(chart, 20, 21),
      basePresent: 0.94,
      baseBox: boxFor(chart, 55, 59),
    })

    const v50Assessed = Result.getOrThrow(chartAssessmentsFromBoxes({ chart, protocol, funding }, prepared, resp))
    expect(v50Assessed.base.first.status).toBe('NOT_IDENTIFIED')

    const resolved = Result.getOrThrow(
      resolveFundedChartAssessmentsFromBoxes({ chart, protocol, funding, macro: neutralMacro }, prepared, resp),
    )
    expect(resolved.assessments.base.first.status).toBe('ASSESSED')
    expect(resolved.assessments.base.last.status).toBe('ASSESSED')
    expect(resolved.diagnostics.recoveredAnchors.base).toBe(true)
    const candProps = Result.getOrThrow(
      buildProposalsFromAssessments({ chart, protocol, funding, macro: neutralMacro }, resolved.assessments),
    )
    expect(candProps).toHaveLength(1)
    expect(candProps[0]?.source.setup).toBe(EntrySetup.BaseBreakout)
  })

  test('Stage-1 fails closed on low presence, zero-area box, volume panel, and unfunded flat charts', () => {
    const bars = make60Bars({
      20: [99.8, 100.05, 99.4, 99.9],
      39: [100.0, 101.2, 99.95, 100.05],
      55: [99.7, 99.9, 99.45, 99.75],
      56: [99.75, 99.9, 99.48, 99.8],
      59: [99.9, 100.1, 99.85, 100.05],
    })
    const chart = Result.getOrThrow(makeNativeChartEvidence({ symbol: 'AAPL', windowEndAt, bars }))
    const funding = {
      bidMicros: '100000000',
      askMicros: '100020000',
      capitalMicros: '92773000000',
      cryptoFeeTier: null,
      displayedBidQuantityAtoms: '500000000000',
    }
    const prepared = Result.getOrThrow(buildChartJevRequest({ chart, protocol, funding }))
    const sBox = boxFor(chart, 20, 20)
    const rBox = boxFor(chart, 39, 39)
    const bBox = boxFor(chart, 55, 56)

    for (const resp of [
      stage1Response({
        supportPresent: 0.3,
        supportBox: sBox,
        resistancePresent: 0.2,
        resistanceBox: rBox,
        basePresent: 0.1,
        baseBox: bBox,
      }),
      stage1Response({
        supportPresent: 0.95,
        supportBox: { ...sBox, right: sBox.left },
        resistancePresent: 0.95,
        resistanceBox: { ...rBox, bottom: rBox.top },
        basePresent: 0.95,
        baseBox: { ...bBox, left: bBox.right },
      }),
      stage1Response({
        supportPresent: 0.95,
        supportBox: { top: 0.8, bottom: 0.92, left: 0.1, right: 0.9 },
        resistancePresent: 0.95,
        resistanceBox: { top: 0.8, bottom: 0.92, left: 0.1, right: 0.9 },
        basePresent: 0.95,
        baseBox: { top: 0.8, bottom: 0.92, left: 0.1, right: 0.9 },
      }),
    ]) {
      const resolved = Result.getOrThrow(
        resolveFundedChartAssessmentsFromBoxes({ chart, protocol, funding }, prepared, resp),
      )
      expect(resolved.assessments.support.anchor.status).toBe('NOT_IDENTIFIED')
      expect(resolved.assessments.resistance.anchor.status).toBe('NOT_IDENTIFIED')
      expect(resolved.assessments.base.first.status).toBe('NOT_IDENTIFIED')
      expect(
        Result.getOrThrow(buildProposalsFromAssessments({ chart, protocol, funding }, resolved.assessments)),
      ).toHaveLength(0)
    }
  })

  test('Stage-1 and Stage-2 candidate requests apply official Jev 1.16 craft, compress cleanly, and support permutation probes', () => {
    const bars = make60Bars({
      20: [99.9, 100.05, 99.45, 99.95],
      39: [100.01, 101.25, 99.98, 100.08],
      59: [99.96, 100.06, 99.94, 100.01],
    })
    const chart = Result.getOrThrow(makeNativeChartEvidence({ symbol: 'AAPL', windowEndAt, bars }))
    const funding = {
      bidMicros: '100000000',
      askMicros: '100020000',
      capitalMicros: '92773000000',
      cryptoFeeTier: null,
      displayedBidQuantityAtoms: '500000000000',
    }
    const candChartReq = Result.getOrThrow(buildJev116CandidateChartRequest({ chart, protocol, funding }))
    expect(candChartReq.request.model).toBe('jev-1.16.0')
    expect(Object.keys(candChartReq.request.assets ?? {})).toHaveLength(1)
    expect(candChartReq.request.questions['support_present']?.instructions).toBeTypeOf('object')

    const v50Req = Result.getOrThrow(buildChartJevRequest({ chart, protocol, funding }))
    const resolved = Result.getOrThrow(
      resolveFundedChartAssessmentsFromBoxes(
        { chart, protocol, funding, macro: neutralMacro },
        v50Req,
        stage1Response({
          supportPresent: 0.92,
          supportBox: boxFor(chart, 20, 20),
          resistancePresent: 0.95,
          resistanceBox: boxFor(chart, 39, 39),
          basePresent: 0.1,
          baseBox: boxFor(chart, 10, 12),
        }),
      ),
    )
    const proposals = Result.getOrThrow(
      buildProposalsFromAssessments({ chart, protocol, funding, macro: neutralMacro }, resolved.assessments),
    )
    expect(proposals).toHaveLength(1)
    const proposal = proposals[0]!

    const candEntryReq = Result.getOrThrow(
      buildJev116CandidateEntryRequest({
        chart,
        assessments: resolved.assessments,
        proposals: [proposal],
        funding,
        macro: neutralMacro,
        expectedBarCount: 60,
      }),
    )
    expect(candEntryReq).not.toBeNull()
    if (candEntryReq === null) return

    expect(candEntryReq.request.model).toBe('jev-1.16.0')
    expect(candidateRegimeIdentifiableName in candEntryReq.request.questions).toBe(true)
    expect(speculativeContinuationQuestionName(proposal.source.setup) in candEntryReq.request.questions).toBe(true)
    const regimeQ = candEntryReq.request.questions['intraday_regime']
    expect(regimeQ?.type).toBe('choice')
    if (regimeQ?.type === 'choice') {
      expect(Object.values(regimeQ.criteria)[0]).toBeTypeOf('object')
    }

    const compressed = zstdCompressSync(Buffer.from(candEntryReq.body), {
      params: { [constants.ZSTD_c_compressionLevel]: 1, [constants.ZSTD_c_windowLog]: 17 },
    })
    expect(compressed.byteLength).toBeLessThan(Buffer.byteLength(candEntryReq.body))

    const permuted = Result.getOrThrow(buildPermutedRegimeProbeRequest(candEntryReq.request))
    const primaryWireBody = JSON.stringify(candEntryReq.request)
    expect(permuted.requestHash).toBe(candEntryReq.requestHash)
    expect(permuted.wireBody).not.toBe(primaryWireBody)
    expect(permuted.wireHash).not.toBe(sha256(primaryWireBody))
    if (permuted.request.questions['intraday_regime']?.type === 'choice' && regimeQ?.type === 'choice') {
      expect(Object.keys(permuted.request.questions['intraday_regime'].criteria)).toEqual(
        Object.keys(regimeQ.criteria).toReversed(),
      )
    }

    const pResp: JevResponse = {
      model: jevModel,
      answers: {
        intraday_regime: {
          type: 'choice',
          choice: 'clean_trend_continuation',
          confidence: 0.7,
          probabilities: {
            clean_trend_continuation: 0.7,
            range_breakout: 0.1,
            choppy_range: 0.1,
            exhaustion_reversal: 0.1,
          },
        },
      },
      usage: { input_tokens: 100, output_tokens: 0 },
    }
    const qResp: JevResponse = {
      model: jevModel,
      answers: {
        intraday_regime: {
          type: 'choice',
          choice: 'exhaustion_reversal',
          confidence: 0.6,
          probabilities: {
            clean_trend_continuation: 0.2,
            range_breakout: 0.1,
            choppy_range: 0.1,
            exhaustion_reversal: 0.6,
          },
        },
      },
      usage: { input_tokens: 100, output_tokens: 0 },
    }
    expect(Result.getOrThrow(checkRegimeOrderStability(pResp, pResp)).stable).toBe(true)
    expect(Result.getOrThrow(checkRegimeOrderStability(pResp, qResp)).stable).toBe(false)
    expect(rewardToRiskBucket(250n, 100n)).toBe('STRONG_ASYMMETRIC')
    expect(rewardToRiskBucket(130n, 100n)).toBe('ASYMMETRIC')
    expect(rewardToRiskBucket(60n, 100n)).toBe('BALANCED')
    expect(rewardToRiskBucket(20n, 100n)).toBe('LOW')
  })

  test('Stage-2 guards bimodal Score traps, gates unidentifiable regimes, and ranks by exact BigInt EV', () => {
    const bars = make60Bars({
      20: [99.9, 100.05, 99.45, 99.95],
      39: [100.01, 101.25, 99.98, 100.08],
      59: [99.96, 100.06, 99.94, 100.01],
    })
    const chart = Result.getOrThrow(makeNativeChartEvidence({ symbol: 'AAPL', windowEndAt, bars }))
    const funding = {
      bidMicros: '100000000',
      askMicros: '100020000',
      capitalMicros: '92773000000',
      cryptoFeeTier: null,
      displayedBidQuantityAtoms: '500000000000',
    }
    const v50Req = Result.getOrThrow(buildChartJevRequest({ chart, protocol, funding }))
    const resolved = Result.getOrThrow(
      resolveFundedChartAssessmentsFromBoxes(
        { chart, protocol, funding, macro: neutralMacro },
        v50Req,
        stage1Response({
          supportPresent: 0.92,
          supportBox: boxFor(chart, 20, 20),
          resistancePresent: 0.95,
          resistanceBox: boxFor(chart, 39, 39),
          basePresent: 0.1,
          baseBox: boxFor(chart, 10, 12),
        }),
      ),
    )
    const proposal = Result.getOrThrow(
      buildProposalsFromAssessments({ chart, protocol, funding, macro: neutralMacro }, resolved.assessments),
    )[0]!
    const entryReq = Result.getOrThrow(
      buildJev116CandidateEntryRequest({
        chart,
        assessments: resolved.assessments,
        proposals: [proposal],
        funding,
        macro: neutralMacro,
        expectedBarCount: 60,
      }),
    )!
    const names = compositeQuestionNames(proposal.source.setup)
    const legendOf = (name: string) => {
      const q = entryReq.request.questions[name]
      if (q?.type !== 'score') throw new Error('expected score')
      return Object.fromEntries(q.criteria.map((c, i) => [String(i), c]))
    }

    const bimodalResp = Result.getOrThrow(
      decodeJevResponse(entryReq.request, {
        model: jevModel,
        answers: {
          [candidateRegimeIdentifiableName]: { type: 'noul', noul: 0.2 },
          intraday_regime: {
            type: 'choice',
            choice: 'exhaustion_reversal',
            confidence: 0.9,
            probabilities: {
              clean_trend_continuation: 0.04,
              range_breakout: 0.03,
              choppy_range: 0.03,
              exhaustion_reversal: 0.9,
            },
          },
          [names.setup]: { type: 'noul', noul: 0.85 },
          [names.stop]: { type: 'noul', noul: 0.85 },
          [names.cleanliness]: {
            type: 'score',
            score: 2,
            confidence: 0.5,
            probabilities: { '0': 0.5, '1': 0, '2': 0, '3': 0, '4': 0.5 },
            legend: legendOf(names.cleanliness),
          },
          [names.momentum]: {
            type: 'score',
            score: 3,
            confidence: 0.8,
            probabilities: { '0': 0, '1': 0, '2': 0, '3': 1, '4': 0 },
            legend: legendOf(names.momentum),
          },
          [names.path]: {
            type: 'score',
            score: 3,
            confidence: 0.8,
            probabilities: { '0': 0, '1': 0, '2': 0, '3': 1, '4': 0 },
            legend: legendOf(names.path),
          },
          [speculativeContinuationQuestionName(proposal.source.setup)]: { type: 'noul', noul: 0.8 },
        },
        usage: { input_tokens: 2000, output_tokens: 0 },
      }),
    )
    const bimodalEval = Result.getOrThrow(
      evaluateJev116CandidateProposals({
        proposals: [proposal],
        response: bimodalResp,
        verifiedRequest: entryReq.request,
      }),
    )
    expect(bimodalEval.supported).toHaveLength(0)
    expect(bimodalEval.rejections).toEqual([{ proposalId: proposal.proposalId, reason: 'BIMODAL_OR_TAIL_SCORE_RISK' }])

    const lowEvResp = Result.getOrThrow(
      decodeJevResponse(entryReq.request, {
        model: jevModel,
        answers: {
          [candidateRegimeIdentifiableName]: { type: 'noul', noul: 0.9 },
          intraday_regime: {
            type: 'choice',
            choice: 'exhaustion_reversal',
            confidence: 0.95,
            probabilities: {
              clean_trend_continuation: 0.02,
              range_breakout: 0.02,
              choppy_range: 0.01,
              exhaustion_reversal: 0.95,
            },
          },
          [names.setup]: { type: 'noul', noul: 0.7 },
          [names.stop]: { type: 'noul', noul: 0.7 },
          [names.cleanliness]: {
            type: 'score',
            score: 1,
            confidence: 0.8,
            probabilities: { '0': 0.2, '1': 0.6, '2': 0.2, '3': 0, '4': 0 },
            legend: legendOf(names.cleanliness),
          },
          [names.momentum]: {
            type: 'score',
            score: 1,
            confidence: 0.8,
            probabilities: { '0': 0.2, '1': 0.6, '2': 0.2, '3': 0, '4': 0 },
            legend: legendOf(names.momentum),
          },
          [names.path]: {
            type: 'score',
            score: 1,
            confidence: 0.8,
            probabilities: { '0': 0.2, '1': 0.6, '2': 0.2, '3': 0, '4': 0 },
            legend: legendOf(names.path),
          },
          [speculativeContinuationQuestionName(proposal.source.setup)]: { type: 'noul', noul: 0.1 },
        },
        usage: { input_tokens: 2000, output_tokens: 0 },
      }),
    )
    const lowEvEval = Result.getOrThrow(
      evaluateJev116CandidateProposals({
        proposals: [proposal],
        response: lowEvResp,
        verifiedRequest: entryReq.request,
      }),
    )
    expect(lowEvEval.supported).toHaveLength(0)
    expect(lowEvEval.rejections[0]?.reason).toBe('NON_POSITIVE_MODELED_EV')

    const lowRr = {
      proposal,
      symbol: 'AAPL',
      proposalId: 'p-low',
      structuralSupport: 0.9,
      effectiveWinProbBps: 8_500,
      regimeIdentifiable: true,
      effectiveExhaustion: 0.05,
      continuationRoom: 0.6,
      modeledGainMicros: 22_000_000n,
      modeledLossMicros: 65_000_000n,
      modeledEvMicros: 8_950_000n,
      modeledEvRatioBps: 1376n,
    }
    const highRr = {
      proposal,
      symbol: 'NVDA',
      proposalId: 'p-high',
      structuralSupport: 0.78,
      effectiveWinProbBps: 7_500,
      regimeIdentifiable: true,
      effectiveExhaustion: 0.1,
      continuationRoom: 0.85,
      modeledGainMicros: 150_000_000n,
      modeledLossMicros: 65_000_000n,
      modeledEvMicros: 96_250_000n,
      modeledEvRatioBps: 14_807n,
    }
    expect(selectJev116CandidateEntries([lowRr, highRr], 1)[0]?.proposalId).toBe('p-high')
  })

  test('offline benchmark compares Stage-2 under identical probability assumptions with explicit modeling labels', () => {
    const report = runJev116CandidateBenchmark()
    expect(report.schemaVersion).toBe('bayn.jev116-candidate-benchmark.v2')
    expect(report.mode).toBe('BENCHMARK_SYNTHETIC_CONTROL_VS_CANDIDATE')
    expect(report.executionAuthority).toBe('none')
    expect(report.labeledGroundTruth).toBe('SYNTHETIC_FIXTURE_LABELS_ONLY')
    if (report.mode === 'BENCHMARK_SYNTHETIC_CONTROL_VS_CANDIDATE') {
      expect(report.stage1.negativeScenarios).toBe(6)
      expect(report.stage1.v50.falsePositives).toBe(0)
      expect(report.stage1.candidate.falsePositives).toBe(0)
      expect(report.stage1.candidate.totalProposals).toBeGreaterThan(report.stage1.v50.totalProposals)
      expect(report.stage1.candidate.recoveryRate!).toBeGreaterThan(report.stage1.v50.recoveryRate!)
    }
    expect(report.stage2).not.toBeNull()
    if (report.stage2 !== null) {
      expect(report.stage2.evaluationBasis).toBe('SYNTHETIC_HYPOTHETICAL_MODELED_PAYOFF_NOT_REALIZED_EV')
      expect(report.stage2.v50.meanModeledLossMicros).toBe('65000000')
      expect(report.stage2.candidate.meanModeledLossMicros).toBe('65000000')
      expect(BigInt(report.stage2.candidate.meanModeledGainMicros)).toBeGreaterThan(
        BigInt(report.stage2.v50.meanModeledGainMicros),
      )
      expect(report.stage2.candidate.meanSelectedRr).toBeGreaterThan(report.stage2.v50.meanSelectedRr)

      const shared = report.stage2.hypotheticalPayoffUnderSharedAssumptions
      for (const key of ['5000', '6000', '7000'] as const) {
        const entry = shared.bySharedFixedWinProbBps[key]
        expect(BigInt(entry.deltaMeanHypotheticalPayoffMicros)).toBeGreaterThan(0n)
      }
      // Under the identical score-derived proxy, v50 picked the higher-aesthetic (higher-prob) low-R:R setup,
      // yet the candidate's asymmetric payoff geometry still yields higher hypothetical payoff.
      expect(shared.underSharedCandidateScoreProxy.v50MeanAssumedWinProbBps).toBeGreaterThan(
        shared.underSharedCandidateScoreProxy.candidateMeanAssumedWinProbBps,
      )
      expect(BigInt(shared.underSharedCandidateScoreProxy.deltaMeanHypotheticalPayoffMicros)).toBeGreaterThan(0n)

      expect(report.stage2.candidate.bimodalTrapsRejected).toBe(4)
      expect(report.stage2.candidate.unidentifiableRegimesNeutralized).toBe(2)
      expect(report.stage2.candidate.orderStabilityChecks).toEqual({
        stableAccepted: true,
        unstableFlagged: true,
      })
    }
  })

  test('resolveFundedChartAssessmentsFromBoxes fails closed when prepared request model differs from protocol', () => {
    const bars = make60Bars({
      20: [99.9, 100.05, 99.45, 99.95],
      39: [100.01, 101.05, 99.98, 100.08],
      59: [99.96, 100.06, 99.94, 100.01],
    })
    const chart = Result.getOrThrow(makeNativeChartEvidence({ symbol: 'AAPL', windowEndAt, bars }))
    const funding = {
      bidMicros: '100000000',
      askMicros: '100020000',
      capitalMicros: '92773000000',
      cryptoFeeTier: null,
      displayedBidQuantityAtoms: '500000000000',
    }
    const v49Protocol = Result.getOrThrow(decodeJevProtocol(v49))
    const v50Prepared = Result.getOrThrow(buildChartJevRequest({ chart, protocol, funding }))
    const resp = stage1Response({
      supportPresent: 0.92,
      supportBox: boxFor(chart, 20, 20),
      resistancePresent: 0.95,
      resistanceBox: boxFor(chart, 39, 39),
      basePresent: 0.1,
      baseBox: boxFor(chart, 10, 12),
    })
    const mismatch = resolveFundedChartAssessmentsFromBoxes(
      { chart, protocol: v49Protocol, funding, macro: neutralMacro },
      v50Prepared,
      resp,
    )
    expect(Result.isFailure(mismatch)).toBe(true)
    if (Result.isFailure(mismatch)) {
      expect(mismatch.failure.message).toContain('model differs from protocol model')
    }
  })

  test('offline private Stage-1 replay supports faithful unlabeled v49/1.14 receipts (compact JSON, NDJSON, and native handoff) and fails closed on tampering', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bayn-jev-replay-'))
    try {
      const v49Protocol = Result.getOrThrow(decodeJevProtocol(v49))
      const bars = make60Bars({
        20: [99.9, 100.05, 99.45, 99.95], // funded support
        38: [100.02, 100.04, 99.98, 100.01], // lower shoulder
        39: [100.01, 101.05, 99.98, 100.08], // defining peak
        59: [99.96, 100.06, 99.94, 100.01],
      })
      const chartSource = { symbol: 'AAPL', windowEndAt, bars }
      const chart = Result.getOrThrow(makeNativeChartEvidence(chartSource))
      const funding = {
        bidMicros: '100000000',
        askMicros: '100020000',
        capitalMicros: '92773000000',
        cryptoFeeTier: null,
        displayedBidQuantityAtoms: '500000000000',
      }
      const v49Prepared = Result.getOrThrow(buildChartJevRequest({ chart, protocol: v49Protocol, funding }))
      const v49BoxResp = stage1Response(
        {
          supportPresent: 0.92,
          supportBox: boxFor(chart, 20, 20),
          resistancePresent: 0.95,
          resistanceBox: boxFor(chart, 38, 39),
          basePresent: 0.1,
          baseBox: boxFor(chart, 10, 12),
        },
        retainedJevModelV49,
      )
      const compactReceipt = {
        receiptId: 'v49-compact-1',
        chartSource,
        funding,
        boxResponse: v49BoxResp,
        protocolVersion: 'bayn.jev.protocol.v49',
        macro: neutralMacro,
        visualRequestHash: v49Prepared.requestHash,
        visualResponseHash: hash(v49BoxResp),
      }

      // 1) Compact JSON array replay
      const compactJsonPath = join(dir, 'compact.json')
      writeFileSync(compactJsonPath, JSON.stringify([compactReceipt]))
      const jsonReport = runJev116CandidateBenchmark(compactJsonPath)
      expect(jsonReport.schemaVersion).toBe('bayn.jev116-candidate-benchmark.v2')
      expect(jsonReport.mode).toBe('OFFLINE_UNLABELED_STAGE1_BOX_REPLAY')
      expect(jsonReport.researchOnly).toBe(true)
      expect(jsonReport.executionAuthority).toBe('none')
      expect(jsonReport.stage2).toBeNull()
      if (jsonReport.mode === 'OFFLINE_UNLABELED_STAGE1_BOX_REPLAY') {
        expect(jsonReport.modelRelabelingPerformed).toBe(false)
        expect(jsonReport.liveModelCallsMade).toBe(0)
        expect(jsonReport.labeledGroundTruth).toBe('NONE_UNLABELED_INPUT')
        expect(jsonReport.stage1.totalInputRows).toBe(1)
        expect(jsonReport.stage1.replayedBoxReceipts).toBe(1)
        expect(jsonReport.stage1.protocolVersionsObserved).toEqual({ 'bayn.jev.protocol.v49': 1 })
        expect(jsonReport.stage1.sourceModelsObserved).toEqual({ 'jev-1.14.0': 1 })
        expect(jsonReport.stage1.hashBindingsVerified).toEqual({
          requestHashChecksPassed: 1,
          responseHashChecksPassed: 1,
        })
        expect(jsonReport.stage1.baseline.totalProposals).toBe(0)
        expect(jsonReport.stage1.candidateDeterministicAnchor.totalProposals).toBe(1)
        expect(jsonReport.stage1.candidateDeterministicAnchor.recoveredAnchors.resistance).toBe(1)
        expect(jsonReport.stage1.delta.totalProposals).toBe(1)
        // Fabricated ground-truth label fields MUST NOT exist on unlabeled replay output.
        for (const forbidden of [
          'positiveScenarios',
          'negativeScenarios',
          'recoveryRate',
          'deltaRecoveryRate',
          'falsePositives',
        ]) {
          expect(forbidden in jsonReport.stage1).toBe(false)
        }
      }

      // 2) Compact NDJSON replay
      const ndjsonPath = join(dir, 'compact.ndjson')
      writeFileSync(ndjsonPath, `${JSON.stringify(compactReceipt)}\n\n${JSON.stringify(compactReceipt)}\n`)
      const ndjsonReport = runJev116CandidateBenchmark(ndjsonPath)
      if (ndjsonReport.mode === 'OFFLINE_UNLABELED_STAGE1_BOX_REPLAY') {
        expect(ndjsonReport.stage1.totalInputRows).toBe(2)
        expect(ndjsonReport.stage1.replayedBoxReceipts).toBe(2)
        expect(ndjsonReport.stage1.sourceModelsObserved).toEqual({ 'jev-1.14.0': 2 })
      }

      // 3) Native Bayn handoff v49/1.14 receipt (READY + SOURCE_INFEASIBLE skipped)
      const v49Req = entryEvaluationRequestFixture('2026-12-18T15:30:32.000Z', 'AAPL', undefined, v49)
      const v49Completion = entryCompletionFixture(v49Req)
      const infeasibleHandoff = {
        ...v49Completion.handoff,
        disposition: { status: 'SOURCE_INFEASIBLE' as const },
      }
      const handoffPath = join(dir, 'handoffs.ndjson')
      writeFileSync(
        handoffPath,
        [
          JSON.stringify({ input: v49Req.request, handoff: v49Completion.handoff }),
          JSON.stringify({ input: v49Req.request, handoff: infeasibleHandoff }),
        ].join('\n'),
      )
      const handoffReport = runJev116CandidateBenchmark(handoffPath)
      if (handoffReport.mode === 'OFFLINE_UNLABELED_STAGE1_BOX_REPLAY') {
        expect(handoffReport.stage1.totalInputRows).toBe(2)
        expect(handoffReport.stage1.replayedBoxReceipts).toBe(1)
        expect(handoffReport.stage1.skippedNonBoxDispositions).toEqual({
          SOURCE_INFEASIBLE: 1,
          VISUAL_FAILED: 0,
          PREPARATION_FAILED: 0,
        })
        expect(handoffReport.stage1.protocolVersionsObserved).toEqual({ 'bayn.jev.protocol.v49': 1 })
        expect(handoffReport.stage1.sourceModelsObserved).toEqual({ 'jev-1.14.0': 1 })
        expect(handoffReport.stage1.hashBindingsVerified).toEqual({
          requestHashChecksPassed: 1,
          responseHashChecksPassed: 1,
        })
      }

      // 4) Fail-closed negative cases
      const expectRejected = (name: string, payload: unknown) => {
        const path = join(dir, `${name}.json`)
        writeFileSync(path, JSON.stringify([payload]))
        expect(() => runJev116CandidateBenchmark(path)).toThrow()
      }
      expectRejected('v50-with-114', { ...compactReceipt, protocolVersion: 'bayn.jev.protocol.v50' })
      expectRejected('v49-with-116', {
        ...compactReceipt,
        boxResponse: { ...v49BoxResp, model: jevModel },
        visualResponseHash: hash({ ...v49BoxResp, model: jevModel }),
      })
      const { protocolVersion: _drop, ...noProtocol } = compactReceipt
      expectRejected('missing-protocol', noProtocol)
      expectRejected('conflicting-protocol', { ...compactReceipt, protocol: v50 })
      expectRejected('tampered-req-hash', { ...compactReceipt, visualRequestHash: '0'.repeat(64) })
      expectRejected('tampered-resp-hash', { ...compactReceipt, visualResponseHash: 'f'.repeat(64) })
      expectRejected('invalid-funding', { ...compactReceipt, funding: { ...funding, bidMicros: '0' } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
