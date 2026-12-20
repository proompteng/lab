import { describe, expect, it } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import { makeStrategyProtocolHashResult } from '../contracts'
import { canonicalHashV1Result } from '../hash'
import { strictParseOptions } from '../schemas'
import {
  JevProbabilityCalibrationDecisionSchema,
  JevProbabilityCalibrationFeatureSet,
  JevProbabilityCalibrationMode,
  JevProbabilityCalibrationRejectionReason,
  JevProbabilityCalibrationSide,
  applyProbabilityCalibrationSizeMultiplier,
  calGapQqqV53OosFoldPolicy,
  calOnlyV53OosFoldPolicy,
  computeCausalDirectionalGapBps,
  computeCausalQqqAlignBps,
  computeJevPMin2,
  decodeJevProbabilityCalibrationPolicy,
  disabledProbabilityCalibrationPolicy,
  evaluateJevProbabilityCalibration,
  jevProbabilityCalibrationPolicyHash,
  jevProbabilityCalibrationPolicyPresets,
  scaleRiskBudgetMicrosByCalibrationMultiplier,
  type JevProbabilityCalibrationPolicy,
} from './probability-calibration'
import {
  candidateJevProtocolV51Identity,
  candidateJevProtocolV52Identity,
  candidateJevProtocolV53Identity,
  candidateJevProtocolV54Identity,
  jevBehaviorHash,
  jevDocumentsByVersion,
} from './protocol'
import {
  v47EquityPolicyHash,
  v51EquityPolicyHash,
  v52EquityPolicyHash,
  v53EquityPolicyHash,
  v54EquityPolicyHash,
} from './v47-equity-policy'

const NANO_SCALE = 1_000_000_000
const EVALUATED_AT = '2026-12-18T14:40:00.000Z'
const FEATURE_OBSERVED_AT = '2026-12-18T14:39:00.000Z'

interface ParityFixture {
  readonly label: string
  readonly symbol: string
  readonly side: JevProbabilityCalibrationSide
  readonly entryPriceMicros: string
  readonly stopPriceMicros: string
  readonly targetPriceMicros: string
  readonly pMin2: number
  readonly dirGapBps: number
  readonly qqqAlignBps: number
  readonly calOnly: {
    readonly p: number
    readonly effRr: number
    readonly costR: number
    readonly evR: number
    readonly mult: number
  }
  readonly calGapQqq: {
    readonly p: number
    readonly effRr: number
    readonly costR: number
    readonly evR: number
    readonly mult: number
  }
}

// Real completed Jev proposals extracted from immutable #17456 bundle
// (s3://agents-artifacts / /var/cache/agents-shared/bayn/jev-compound-v1)
// scored by Python FittedMetaLabelModel on the final OOS fold (2026-12-18, 38 sessions, 2,560 examples).
const PYTHON_PARITY_FIXTURES: readonly ParityFixture[] = [
  {
    label: '2026-12-18 MU LONG veto (7467a979b87f)',
    symbol: 'MU',
    side: JevProbabilityCalibrationSide.Long,
    entryPriceMicros: '793110000',
    stopPriceMicros: '786980000',
    targetPriceMicros: '793340000',
    pMin2: 0.32,
    dirGapBps: -750.0899040636633,
    qqqAlignBps: -0.3327031811442932,
    calOnly: {
      p: 0.6170949003155544,
      effRr: 0.0562805872756978,
      costR: 0.05175269168026105,
      evR: -0.3999273279701091,
      mult: 0.0,
    },
    calGapQqq: {
      p: 0.5803998281845161,
      effRr: 0.0562805872756978,
      costR: 0.05175269168026105,
      evR: -0.43868762031080627,
      mult: 0.0,
    },
  },
  {
    label: '2026-12-18 NVDA SHORT partial (842322451f11)',
    symbol: 'NVDA',
    side: JevProbabilityCalibrationSide.Short,
    entryPriceMicros: '135990000',
    stopPriceMicros: '136360000',
    targetPriceMicros: '135340000',
    pMin2: 0.45,
    dirGapBps: 20.684399608084814,
    qqqAlignBps: -1.2930110054644621,
    calOnly: {
      p: 0.42871752175965916,
      effRr: 2.0,
      costR: 0.1470162162162144,
      evR: 0.13913634906276307,
      mult: 0.4174090471882892,
    },
    calGapQqq: {
      p: 0.42504072120709097,
      effRr: 2.0,
      costR: 0.1470162162162144,
      evR: 0.12810594740505854,
      mult: 0.3843178422151756,
    },
  },
  {
    label: '2026-12-18 INTC SHORT partial (235dfb3b9562)',
    symbol: 'INTC',
    side: JevProbabilityCalibrationSide.Short,
    entryPriceMicros: '57190000',
    stopPriceMicros: '57310000',
    targetPriceMicros: '56940000',
    pMin2: 0.42,
    dirGapBps: 247.44027303754316,
    qqqAlignBps: -11.026605746245671,
    calOnly: {
      p: 0.42006961732064985,
      effRr: 2.0,
      costR: 0.1906333333333261,
      evR: 0.06957551862862343,
      mult: 0.2087265558858703,
    },
    calGapQqq: {
      p: 0.4294452306946412,
      effRr: 2.0,
      costR: 0.1906333333333261,
      evR: 0.09770235875059752,
      mult: 0.29310707625179255,
    },
  },
  {
    label: '2026-12-18 AMZN LONG partial (54f97cdac19b)',
    symbol: 'AMZN',
    side: JevProbabilityCalibrationSide.Long,
    entryPriceMicros: '260020000',
    stopPriceMicros: '258930000',
    targetPriceMicros: '261410000',
    pMin2: 0.43,
    dirGapBps: 52.79586881960787,
    qqqAlignBps: 11.656411212560982,
    calOnly: {
      p: 0.450117257675157,
      effRr: 1.9128440366973511,
      costR: 0.09542018348624072,
      evR: 0.21570118634740532,
      mult: 0.647103559042216,
    },
    calGapQqq: {
      p: 0.4562378524852491,
      effRr: 1.9128440366973511,
      costR: 0.09542018348624072,
      evR: 0.23352952444102293,
      mult: 0.7005885733230688,
    },
  },
  {
    label: '2026-12-18 INTC LONG partial (de307ba6fd88)',
    symbol: 'INTC',
    side: JevProbabilityCalibrationSide.Long,
    entryPriceMicros: '57070000',
    stopPriceMicros: '56900000',
    targetPriceMicros: '57290000',
    pMin2: 0.5,
    dirGapBps: -247.44027303754316,
    qqqAlignBps: 11.656411212560982,
    calOnly: {
      p: 0.4445748799399641,
      effRr: 1.9411764705882062,
      costR: 0.13428235294117513,
      evR: 0.17329082335282392,
      mult: 0.5198724700584718,
    },
    calGapQqq: {
      p: 0.42630882527610825,
      effRr: 1.9411764705882062,
      costR: 0.13428235294117513,
      evR: 0.11956713316501316,
      mult: 0.3587013994950395,
    },
  },
  {
    label: '2026-11-20 INTC SHORT capped 1.5x (53fefc26d0aa)',
    symbol: 'INTC',
    side: JevProbabilityCalibrationSide.Short,
    entryPriceMicros: '52730000',
    stopPriceMicros: '52910000',
    targetPriceMicros: '52490000',
    pMin2: 0.6,
    dirGapBps: 259.4254937163376,
    qqqAlignBps: 155.78542459851494,
    calOnly: {
      p: 0.4361273332035534,
      effRr: 1.9999999999999603,
      costR: 0.11717777777777795,
      evR: 0.1912042218328649,
      mult: 0.5736126654985947,
    },
    calGapQqq: {
      p: 0.5488241535161639,
      effRr: 1.9999999999999603,
      costR: 0.11717777777777795,
      evR: 0.5292946827706919,
      mult: 1.5,
    },
  },
  {
    label: '2026-11-20 AMZN SHORT narrow stop <15bp (65cbda830b0a)',
    symbol: 'AMZN',
    side: JevProbabilityCalibrationSide.Short,
    entryPriceMicros: '251910000',
    stopPriceMicros: '252120000',
    targetPriceMicros: '251580000',
    pMin2: 0.28,
    dirGapBps: 144.41205053449966,
    qqqAlignBps: 160.80305041880794,
    calOnly: {
      p: 0.44686396824813296,
      effRr: 2.0,
      costR: 0.26666666666666666,
      evR: 0.07392523807773227,
      mult: 0.2217757142331968,
    },
    calGapQqq: {
      p: 0.5445412671018978,
      effRr: 2.0,
      costR: 0.26666666666666666,
      evR: 0.3669571346390266,
      mult: 1.10087140391708,
    },
  },
  {
    label: '2026-11-25 NVDA LONG both features clipped (6f3a3beaafdb)',
    symbol: 'NVDA',
    side: JevProbabilityCalibrationSide.Long,
    entryPriceMicros: '148000000',
    stopPriceMicros: '147560000',
    targetPriceMicros: '148600000',
    pMin2: 0.52,
    dirGapBps: -734.4996140982755,
    qqqAlignBps: 217.1896765507709,
    calOnly: {
      p: 0.43997286779856315,
      effRr: 2.0,
      costR: 0.13454545454545525,
      evR: 0.1853731488502342,
      mult: 0.5561194465507027,
    },
    calGapQqq: {
      p: 0.503113074843154,
      effRr: 2.0,
      costR: 0.13454545454545525,
      evR: 0.3747937699840069,
      mult: 1.1243813099520206,
    },
  },
]

const validBaseCandidate = {
  symbol: 'NVDA',
  side: JevProbabilityCalibrationSide.Long,
  evaluatedAt: EVALUATED_AT,
  featureObservedAt: FEATURE_OBSERVED_AT,
  entryPriceMicros: '100000000',
  stopPriceMicros: '99500000',
  targetPriceMicros: '100800000',
  pMin2: 0.55,
  dirGapBps: 25,
  qqqAlignBps: 10,
} as const

describe('probability-calibration', () => {
  it('validates frozen #17456 presets, canonical hashes, and rejects malformed policies', () => {
    expect(Result.isSuccess(decodeJevProbabilityCalibrationPolicy(calOnlyV53OosFoldPolicy))).toBe(true)
    expect(Result.isSuccess(decodeJevProbabilityCalibrationPolicy(calGapQqqV53OosFoldPolicy))).toBe(true)
    expect(Result.isSuccess(decodeJevProbabilityCalibrationPolicy(disabledProbabilityCalibrationPolicy))).toBe(true)

    const hCalOnly = Result.getOrThrow(jevProbabilityCalibrationPolicyHash(calOnlyV53OosFoldPolicy))
    const hCalGapQqq = Result.getOrThrow(jevProbabilityCalibrationPolicyHash(calGapQqqV53OosFoldPolicy))
    const hDisabled = Result.getOrThrow(jevProbabilityCalibrationPolicyHash(disabledProbabilityCalibrationPolicy))

    expect(hCalOnly).toBe(Result.getOrThrow(canonicalHashV1Result(calOnlyV53OosFoldPolicy)))
    expect(hCalGapQqq).toBe(Result.getOrThrow(canonicalHashV1Result(calGapQqqV53OosFoldPolicy)))
    expect(hDisabled).toBe(Result.getOrThrow(canonicalHashV1Result(disabledProbabilityCalibrationPolicy)))
    expect(hCalOnly).toBe(jevProbabilityCalibrationPolicyPresets.calOnly.policyHash)
    expect(hCalGapQqq).toBe(jevProbabilityCalibrationPolicyPresets.calGapQqq.policyHash)
    expect(hDisabled).toBe(jevProbabilityCalibrationPolicyPresets.disabled.policyHash)
    expect(new Set([hCalOnly, hCalGapQqq, hDisabled]).size).toBe(3)

    expect(calOnlyV53OosFoldPolicy.sourceModelHash).toBe(
      '7a81726b0021fc65d5eb850416f8ecbde3af6c15068ffce355f0c1390e3b99dd',
    )
    expect(calGapQqqV53OosFoldPolicy.sourceModelHash).toBe(
      '25b11d80a382c9463abb8675ef48a15baaee1f5058dd2e9473955d7b52f7bef1',
    )

    const invalidPolicies: readonly unknown[] = [
      { ...calOnlyV53OosFoldPolicy, meansNano: [0] },
      { ...calGapQqqV53OosFoldPolicy, weightsNano: [0, 0] },
      { ...calOnlyV53OosFoldPolicy, stdsNano: [0, 1] },
      { ...calOnlyV53OosFoldPolicy, stdsNano: [-1, 1] },
      { ...calOnlyV53OosFoldPolicy, maxMultiplierBps: 15_001 },
      { ...calOnlyV53OosFoldPolicy, minimumAllowedStopBps: 100, maximumAllowedStopBps: 50 },
      { ...calOnlyV53OosFoldPolicy, minimumAllowedTargetBps: 100, maximumAllowedTargetBps: 50 },
      { ...calOnlyV53OosFoldPolicy, interceptNano: 1.5 },
      { ...calOnlyV53OosFoldPolicy, extraField: true },
      { ...disabledProbabilityCalibrationPolicy, maxMultiplierBps: 9_999 },
    ]
    for (const invalid of invalidPolicies) {
      expect(Result.isFailure(decodeJevProbabilityCalibrationPolicy(invalid))).toBe(true)
    }

    const badPolicyDecision = evaluateJevProbabilityCalibration(validBaseCandidate, {
      ...calOnlyV53OosFoldPolicy,
      maxMultiplierBps: 20_000,
    })
    expect(badPolicyDecision.admitted).toBe(false)
    expect(badPolicyDecision.sizeMultiplierBps).toBe(0)
    expect(badPolicyDecision.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.InvalidPolicy])

    // Shallow-frozen policies with mutable parameter arrays must never hit the WeakMap cache.
    const mutableWeights = [...calOnlyV53OosFoldPolicy.weightsNano]
    const shallowFrozenPolicy = Object.freeze({
      ...calOnlyV53OosFoldPolicy,
      weightsNano: mutableWeights,
    })
    const initialHash = Result.getOrThrow(jevProbabilityCalibrationPolicyHash(shallowFrozenPolicy))
    const initialDecision = evaluateJevProbabilityCalibration(validBaseCandidate, shallowFrozenPolicy)
    expect(initialDecision.policyHash).toBe(initialHash)

    mutableWeights[0] = 500_000_000
    const updatedHash = Result.getOrThrow(jevProbabilityCalibrationPolicyHash(shallowFrozenPolicy))
    const updatedDecision = evaluateJevProbabilityCalibration(validBaseCandidate, shallowFrozenPolicy)
    expect(updatedHash).not.toBe(initialHash)
    expect(updatedDecision.policyHash).toBe(updatedHash)
    expect(updatedDecision.calibratedProbabilityNano).not.toBe(initialDecision.calibratedProbabilityNano)

    mutableWeights[0] = Number.NaN
    expect(Result.isFailure(jevProbabilityCalibrationPolicyHash(shallowFrozenPolicy))).toBe(true)
    const mutatedInvalidDecision = evaluateJevProbabilityCalibration(validBaseCandidate, shallowFrozenPolicy)
    expect(mutatedInvalidDecision.admitted).toBe(false)
    expect(mutatedInvalidDecision.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.InvalidPolicy])
  })

  it('achieves exact bps parity and <1e-8 numeric parity with Python FittedMetaLabelModel across real #17456 fixtures', () => {
    for (const fixture of PYTHON_PARITY_FIXTURES) {
      const candidate = {
        symbol: fixture.symbol,
        side: fixture.side,
        evaluatedAt: EVALUATED_AT,
        featureObservedAt: FEATURE_OBSERVED_AT,
        entryPriceMicros: fixture.entryPriceMicros,
        stopPriceMicros: fixture.stopPriceMicros,
        targetPriceMicros: fixture.targetPriceMicros,
        pMin2: fixture.pMin2,
        dirGapBps: fixture.dirGapBps,
        qqqAlignBps: fixture.qqqAlignBps,
      }

      for (const [policy, expected] of [
        [calOnlyV53OosFoldPolicy, fixture.calOnly],
        [calGapQqqV53OosFoldPolicy, fixture.calGapQqq],
      ] as const) {
        const decision = evaluateJevProbabilityCalibration(candidate, policy)
        const decoded = Schema.decodeUnknownSync(JevProbabilityCalibrationDecisionSchema, strictParseOptions)(decision)
        expect(decoded).toEqual(decision)

        expect(decision.calibratedProbabilityNano).not.toBeNull()
        expect(decision.effectiveRrNano).not.toBeNull()
        expect(decision.costRNano).not.toBeNull()
        expect(decision.evRNano).not.toBeNull()

        expect(Math.abs(decision.calibratedProbabilityNano! / NANO_SCALE - expected.p)).toBeLessThan(1e-8)
        expect(Math.abs(decision.effectiveRrNano! / NANO_SCALE - expected.effRr)).toBeLessThan(1e-8)
        expect(Math.abs(decision.costRNano! / NANO_SCALE - expected.costR)).toBeLessThan(1e-8)
        expect(Math.abs(decision.evRNano! / NANO_SCALE - expected.evR)).toBeLessThan(1e-8)

        const expectedBps = expected.mult <= 0 ? 0 : Math.floor(expected.mult * 10_000)
        expect(decision.sizeMultiplierBps).toBe(expectedBps)
        expect(decision.admitted).toBe(expectedBps > 0)
        if (expectedBps === 0) {
          expect(decision.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.NonPositiveExpectedValue])
        } else {
          expect(decision.rejectionReasons).toEqual([])
        }
      }
    }
  })

  it('fails closed on inverted bracket geometry (including real Dec 18 META case), non-finite values, missing features, stale and future timestamps', () => {
    // Real 2026-12-18 META LONG proposal d92c13c8f145 has target ($709.69) below entry ($710.00).
    const realInvertedMeta = evaluateJevProbabilityCalibration(
      {
        ...validBaseCandidate,
        symbol: 'META',
        side: JevProbabilityCalibrationSide.Long,
        entryPriceMicros: '710000000',
        stopPriceMicros: '707050000',
        targetPriceMicros: '709690000',
        pMin2: 0.21,
        dirGapBps: 103.21149827270001,
        qqqAlignBps: 1.2930110054644621,
      },
      calGapQqqV53OosFoldPolicy,
    )
    expect(realInvertedMeta.admitted).toBe(false)
    expect(realInvertedMeta.sizeMultiplierBps).toBe(0)
    expect(realInvertedMeta.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.InvalidBracketGeometry])

    // Inverted SHORT geometry (stop <= entry or target >= entry).
    for (const patch of [
      { stopPriceMicros: '100000000', targetPriceMicros: '99000000' },
      { stopPriceMicros: '100500000', targetPriceMicros: '100000000' },
    ]) {
      const dec = evaluateJevProbabilityCalibration({
        ...validBaseCandidate,
        side: JevProbabilityCalibrationSide.Short,
        ...patch,
      })
      expect(dec.admitted).toBe(false)
      expect(dec.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.InvalidBracketGeometry])
    }

    // Non-finite inputs fail closed as InvalidCandidate.
    for (const badCandidate of [
      { ...validBaseCandidate, pMin2: Number.NaN },
      { ...validBaseCandidate, pMin2: Number.POSITIVE_INFINITY },
      { ...validBaseCandidate, pMin2: -0.01 },
      { ...validBaseCandidate, pMin2: 1.01 },
      { ...validBaseCandidate, dirGapBps: Number.NaN },
      { ...validBaseCandidate, qqqAlignBps: Number.NEGATIVE_INFINITY },
      { ...validBaseCandidate, entryPriceMicros: '0' },
      { ...validBaseCandidate, evaluatedAt: 'not-a-timestamp' },
    ]) {
      const dec = evaluateJevProbabilityCalibration(badCandidate, calGapQqqV53OosFoldPolicy)
      expect(dec.admitted).toBe(false)
      expect(dec.sizeMultiplierBps).toBe(0)
      expect(dec.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.InvalidCandidate])
    }

    // Missing required features fail closed under cal_gap_qqq, while cal_only ignores them.
    const { dirGapBps: _gap, qqqAlignBps: _qqq, ...calOnlyCand } = validBaseCandidate
    expect(evaluateJevProbabilityCalibration(calOnlyCand, calGapQqqV53OosFoldPolicy).rejectionReasons).toEqual([
      JevProbabilityCalibrationRejectionReason.MissingRequiredFeature,
    ])
    expect(
      evaluateJevProbabilityCalibration({ ...validBaseCandidate, dirGapBps: null }, calGapQqqV53OosFoldPolicy)
        .rejectionReasons,
    ).toEqual([JevProbabilityCalibrationRejectionReason.MissingRequiredFeature])
    expect(
      evaluateJevProbabilityCalibration({ ...validBaseCandidate, qqqAlignBps: null }, calGapQqqV53OosFoldPolicy)
        .rejectionReasons,
    ).toEqual([JevProbabilityCalibrationRejectionReason.MissingRequiredFeature])
    expect(evaluateJevProbabilityCalibration(calOnlyCand, calOnlyV53OosFoldPolicy).admitted).toBe(true)

    // Stale feature timestamp vs exact 120,000 ms boundary.
    const exactBoundary = evaluateJevProbabilityCalibration(
      {
        ...validBaseCandidate,
        evaluatedAt: '2026-12-18T14:40:00.000Z',
        featureObservedAt: '2026-12-18T14:38:00.000Z',
      },
      calOnlyV53OosFoldPolicy,
    )
    expect(exactBoundary.admitted).toBe(true)
    const stale = evaluateJevProbabilityCalibration(
      {
        ...validBaseCandidate,
        evaluatedAt: '2026-12-18T14:40:00.001Z',
        featureObservedAt: '2026-12-18T14:38:00.000Z',
      },
      calOnlyV53OosFoldPolicy,
    )
    expect(stale.admitted).toBe(false)
    expect(stale.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.StaleFeatureTimestamp])

    // Future timestamp fails closed under BOTH Enabled and DisabledPassthrough.
    for (const policy of [calOnlyV53OosFoldPolicy, disabledProbabilityCalibrationPolicy]) {
      const future = evaluateJevProbabilityCalibration(
        {
          ...validBaseCandidate,
          evaluatedAt: '2026-12-18T14:40:00.000Z',
          featureObservedAt: '2026-12-18T14:40:00.001Z',
        },
        policy,
      )
      expect(future.admitted).toBe(false)
      expect(future.sizeMultiplierBps).toBe(0)
      expect(future.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.FutureFeatureTimestamp])
    }

    // DisabledPassthrough returns exact 1.0x identity for valid geometry and non-future timestamps.
    const passthrough = evaluateJevProbabilityCalibration(validBaseCandidate, disabledProbabilityCalibrationPolicy)
    expect(passthrough.admitted).toBe(true)
    expect(passthrough.passthrough).toBe(true)
    expect(passthrough.sizeMultiplierBps).toBe(10_000)
    expect(passthrough.rejectionReasons).toEqual([])
    expect(Schema.decodeUnknownSync(JevProbabilityCalibrationDecisionSchema, strictParseOptions)(passthrough)).toEqual(
      passthrough,
    )
  })

  it('enforces exact stop/target distance bounds, ZeroQuantizedMultiplier, and decisionHash tamper detection', () => {
    const tightStop = evaluateJevProbabilityCalibration({
      ...validBaseCandidate,
      entryPriceMicros: '100000000',
      stopPriceMicros: '99995000', // 0.5 bps < 1 bp min
      targetPriceMicros: '100500000',
    })
    expect(tightStop.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.StopDistanceOutOfBounds])

    const wideStop = evaluateJevProbabilityCalibration({
      ...validBaseCandidate,
      entryPriceMicros: '100000000',
      stopPriceMicros: '74990000', // 2501 bps > 2500 bp max
      targetPriceMicros: '120000000',
    })
    expect(wideStop.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.StopDistanceOutOfBounds])

    const tightTarget = evaluateJevProbabilityCalibration({
      ...validBaseCandidate,
      entryPriceMicros: '100000000',
      stopPriceMicros: '99500000',
      targetPriceMicros: '100005000', // 0.5 bps < 1 bp min
    })
    expect(tightTarget.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.TargetDistanceOutOfBounds])

    const wideTarget = evaluateJevProbabilityCalibration({
      ...validBaseCandidate,
      entryPriceMicros: '100000000',
      stopPriceMicros: '99500000',
      targetPriceMicros: '150010000', // 5001 bps > 5000 bp max
    })
    expect(wideTarget.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.TargetDistanceOutOfBounds])

    // Tiny positive EV that quantizes to 0 bps fails closed with ZeroQuantizedMultiplier.
    // p = 0.5, effRr = 1.0, costR = 0 => evR = 0. With intercept giving p slightly above 0.5 and tiny evScaleBps=1:
    const tinyEvPolicy: JevProbabilityCalibrationPolicy = {
      ...calOnlyV53OosFoldPolicy,
      weightsNano: [0, 0],
      interceptNano: 100_000, // ~p = 0.500025 => evR ~ 0.00005
      costRefBps: 0,
      evScaleBps: 100, // evR * 100 ~ 0.005 -> floor = 0 bps
    }
    const zeroQuantized = evaluateJevProbabilityCalibration(
      {
        ...validBaseCandidate,
        entryPriceMicros: '100000000',
        stopPriceMicros: '99000000',
        targetPriceMicros: '100666667', // effRr ~ 1.0
      },
      tinyEvPolicy,
    )
    expect(zeroQuantized.admitted).toBe(false)
    expect(zeroQuantized.sizeMultiplierBps).toBe(0)
    expect(zeroQuantized.evRNano).toBeGreaterThan(0)
    expect(zeroQuantized.rejectionReasons).toEqual([JevProbabilityCalibrationRejectionReason.ZeroQuantizedMultiplier])

    // Tamper detection on decision schema.
    const validDecision = evaluateJevProbabilityCalibration(validBaseCandidate, calOnlyV53OosFoldPolicy)
    expect(() =>
      Schema.decodeUnknownSync(
        JevProbabilityCalibrationDecisionSchema,
        strictParseOptions,
      )({ ...validDecision, sizeMultiplierBps: validDecision.sizeMultiplierBps + 1 }),
    ).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(
        JevProbabilityCalibrationDecisionSchema,
        strictParseOptions,
      )({ ...validDecision, admitted: false }),
    ).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(
        JevProbabilityCalibrationDecisionSchema,
        strictParseOptions,
      )({ ...validDecision, decisionHash: 'a'.repeat(64) }),
    ).toThrow()
  })

  it('scales whole-share quantities and risk budgets accurately with exact BigInt downward quantization', () => {
    const shareScale = 1_000_000n
    expect(
      applyProbabilityCalibrationSizeMultiplier({
        baseQuantityAtoms: 101n * shareScale,
        quantityIncrementAtoms: shareScale,
        multiplierBps: 0,
      }),
    ).toBe(0n)
    expect(
      applyProbabilityCalibrationSizeMultiplier({
        baseQuantityAtoms: 101n * shareScale,
        quantityIncrementAtoms: shareScale,
        multiplierBps: 5_000,
      }),
    ).toBe(50n * shareScale)
    expect(
      applyProbabilityCalibrationSizeMultiplier({
        baseQuantityAtoms: 101n * shareScale,
        quantityIncrementAtoms: shareScale,
        multiplierBps: 10_000,
      }),
    ).toBe(101n * shareScale)
    expect(
      applyProbabilityCalibrationSizeMultiplier({
        baseQuantityAtoms: 101n * shareScale,
        quantityIncrementAtoms: shareScale,
        multiplierBps: 12_500,
      }),
    ).toBe(126n * shareScale)
    expect(
      applyProbabilityCalibrationSizeMultiplier({
        baseQuantityAtoms: 101n * shareScale,
        quantityIncrementAtoms: shareScale,
        multiplierBps: 15_000,
      }),
    ).toBe(151n * shareScale)
    expect(
      applyProbabilityCalibrationSizeMultiplier({
        baseQuantityAtoms: 101n * shareScale,
        quantityIncrementAtoms: shareScale,
        multiplierBps: 15_000,
        maxQuantityAtoms: 120n * shareScale,
      }),
    ).toBe(120n * shareScale)

    for (const badBps of [-1, 15_001, Number.NaN, 1.5]) {
      expect(() =>
        applyProbabilityCalibrationSizeMultiplier({
          baseQuantityAtoms: 10n * shareScale,
          quantityIncrementAtoms: shareScale,
          multiplierBps: badBps,
        }),
      ).toThrow(RangeError)
    }
    expect(() =>
      applyProbabilityCalibrationSizeMultiplier({
        baseQuantityAtoms: 10n * shareScale,
        quantityIncrementAtoms: 0n,
        multiplierBps: 10_000,
      }),
    ).toThrow(RangeError)

    expect(
      scaleRiskBudgetMicrosByCalibrationMultiplier({
        baseRiskBudgetMicros: 700_000_000n,
        multiplierBps: 15_000,
      }),
    ).toBe(1_050_000_000n)
    expect(
      scaleRiskBudgetMicrosByCalibrationMultiplier({
        baseRiskBudgetMicros: 700_000_000n,
        multiplierBps: 15_000,
        remainingOpenRiskMicros: 900_000_000n,
      }),
    ).toBe(900_000_000n)

    expect(Result.getOrThrow(computeJevPMin2(0.82, 0.65))).toBe(0.65)
    expect(Result.isFailure(computeJevPMin2(Number.NaN, 0.5))).toBe(true)
    expect(Result.isFailure(computeJevPMin2(0.5, 1.2))).toBe(true)

    expect(
      Result.getOrThrow(
        computeCausalDirectionalGapBps({
          side: JevProbabilityCalibrationSide.Long,
          sessionOpenPriceMicros: 101_000_000n,
          previousRthClosePriceMicros: 100_000_000n,
        }),
      ),
    ).toBeCloseTo(100, 10)
    expect(
      Result.getOrThrow(
        computeCausalDirectionalGapBps({
          side: JevProbabilityCalibrationSide.Short,
          sessionOpenPriceMicros: 101_000_000n,
          previousRthClosePriceMicros: 100_000_000n,
        }),
      ),
    ).toBeCloseTo(-100, 10)
    expect(
      Result.getOrThrow(
        computeCausalQqqAlignBps({
          side: JevProbabilityCalibrationSide.Long,
          qqqClosePriceMicros: 500_500_000n,
          qqqCumulativeVwapMicros: 500_000_000n,
        }),
      ),
    ).toBeCloseTo(10, 10)
    expect(
      Result.isFailure(
        computeCausalQqqAlignBps({
          side: JevProbabilityCalibrationSide.Long,
          qqqClosePriceMicros: 0n,
          qqqCumulativeVwapMicros: 500_000_000n,
        }),
      ),
    ).toBe(true)
  })

  it('property: boundedness, hash integrity, zero-lookahead purity, and monotonicity', () => {
    const positiveWeightPolicy: JevProbabilityCalibrationPolicy = Object.freeze({
      ...calOnlyV53OosFoldPolicy,
      mode: JevProbabilityCalibrationMode.Enabled,
      featureSet: JevProbabilityCalibrationFeatureSet.CalOnly,
      meansNano: Object.freeze([0, 500_000_000]),
      stdsNano: Object.freeze([1_000_000_000, 250_000_000]),
      weightsNano: Object.freeze([0, 500_000_000]),
      interceptNano: 0,
      sourceModelHash: '0'.repeat(64),
    })

    fc.assert(
      fc.property(
        fc.integer({ min: 10_000_000, max: 1_000_000_000 }),
        fc.integer({ min: 20, max: 500 }),
        fc.integer({ min: 20, max: 800 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: -500, max: 500, noNaN: true }),
        fc.double({ min: -250, max: 250, noNaN: true }),
        fc.boolean(),
        (entry, stopBpsInt, targetBpsInt, pMin2, dirGapBps, qqqAlignBps, isShort) => {
          const stopDist = Math.max(1, Math.floor((entry * stopBpsInt) / 10_000))
          const targetDist = Math.max(1, Math.floor((entry * targetBpsInt) / 10_000))
          const stopMicros = isShort ? entry + stopDist : entry - stopDist
          const targetMicros = isShort ? entry - targetDist : entry + targetDist
          if (stopMicros <= 0 || targetMicros <= 0) return

          const candidate = {
            symbol: 'NVDA',
            side: isShort ? JevProbabilityCalibrationSide.Short : JevProbabilityCalibrationSide.Long,
            evaluatedAt: EVALUATED_AT,
            featureObservedAt: FEATURE_OBSERVED_AT,
            entryPriceMicros: String(entry),
            stopPriceMicros: String(stopMicros),
            targetPriceMicros: String(targetMicros),
            pMin2,
            dirGapBps,
            qqqAlignBps,
          }

          const d1 = evaluateJevProbabilityCalibration(candidate, calGapQqqV53OosFoldPolicy)
          const d2 = evaluateJevProbabilityCalibration(candidate, calGapQqqV53OosFoldPolicy)
          expect(d1).toEqual(d2)
          expect(d1.sizeMultiplierBps).toBeGreaterThanOrEqual(0)
          expect(d1.sizeMultiplierBps).toBeLessThanOrEqual(15_000)
          if (d1.calibratedProbabilityNano !== null) {
            expect(d1.calibratedProbabilityNano).toBeGreaterThanOrEqual(0)
            expect(d1.calibratedProbabilityNano).toBeLessThanOrEqual(NANO_SCALE)
          }
          expect(Schema.is(JevProbabilityCalibrationDecisionSchema)(d1)).toBe(true)

          // Zero-lookahead purity: moving featureObservedAt strictly past evaluatedAt always fails closed.
          const futureDecision = evaluateJevProbabilityCalibration(
            { ...candidate, featureObservedAt: '2026-12-18T14:40:00.001Z' },
            calGapQqqV53OosFoldPolicy,
          )
          expect(futureDecision.admitted).toBe(false)
          expect(futureDecision.sizeMultiplierBps).toBe(0)
          expect(futureDecision.rejectionReasons).toEqual([
            JevProbabilityCalibrationRejectionReason.FutureFeatureTimestamp,
          ])
        },
      ),
      { numRuns: 150 },
    )

    // Monotonicity in dirGapBps and qqqAlignBps under positive-weight cal_gap_qqq policy,
    // and in pMin2 under positive-weight cal_only policy.
    fc.assert(
      fc.property(
        fc.double({ min: -300, max: 299, noNaN: true }),
        fc.double({ min: 0.01, max: 300, noNaN: true }),
        fc.double({ min: -150, max: 149, noNaN: true }),
        fc.double({ min: 0.01, max: 150, noNaN: true }),
        fc.double({ min: 0, max: 0.99, noNaN: true }),
        fc.double({ min: 0.001, max: 0.5, noNaN: true }),
        (gapLo, gapDelta, qqqLo, qqqDelta, pLo, pDelta) => {
          const gapHi = Math.min(300, gapLo + gapDelta)
          const qqqHi = Math.min(150, qqqLo + qqqDelta)
          const pHi = Math.min(1, pLo + pDelta)

          const g1 = evaluateJevProbabilityCalibration(
            { ...validBaseCandidate, dirGapBps: gapLo, qqqAlignBps: qqqLo },
            calGapQqqV53OosFoldPolicy,
          )
          const g2 = evaluateJevProbabilityCalibration(
            { ...validBaseCandidate, dirGapBps: gapHi, qqqAlignBps: qqqHi },
            calGapQqqV53OosFoldPolicy,
          )
          expect(g2.calibratedProbabilityNano!).toBeGreaterThanOrEqual(g1.calibratedProbabilityNano!)
          expect(g2.evRNano!).toBeGreaterThanOrEqual(g1.evRNano!)
          expect(g2.sizeMultiplierBps).toBeGreaterThanOrEqual(g1.sizeMultiplierBps)

          const m1 = evaluateJevProbabilityCalibration({ ...validBaseCandidate, pMin2: pLo }, positiveWeightPolicy)
          const m2 = evaluateJevProbabilityCalibration({ ...validBaseCandidate, pMin2: pHi }, positiveWeightPolicy)
          expect(m2.calibratedProbabilityNano!).toBeGreaterThanOrEqual(m1.calibratedProbabilityNano!)
          expect(m2.evRNano!).toBeGreaterThanOrEqual(m1.evRNano!)
          expect(m2.sizeMultiplierBps).toBeGreaterThanOrEqual(m1.sizeMultiplierBps)
        },
      ),
      { numRuns: 100 },
    )

    // Monotonicity of applyProbabilityCalibrationSizeMultiplier in multiplierBps.
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000_000_000n }),
        fc.integer({ min: 0, max: 15_000 }),
        fc.integer({ min: 0, max: 15_000 }),
        (baseQty, bpsA, bpsB) => {
          const lo = Math.min(bpsA, bpsB)
          const hi = Math.max(bpsA, bpsB)
          const qLo = applyProbabilityCalibrationSizeMultiplier({
            baseQuantityAtoms: baseQty,
            quantityIncrementAtoms: 1_000_000n,
            multiplierBps: lo,
          })
          const qHi = applyProbabilityCalibrationSizeMultiplier({
            baseQuantityAtoms: baseQty,
            quantityIncrementAtoms: 1_000_000n,
            multiplierBps: hi,
          })
          expect(qHi).toBeGreaterThanOrEqual(qLo)
        },
      ),
      { numRuns: 100 },
    )
  })

  it('leaves all pinned v44..v54 protocol and equity policy hashes byte-for-byte unchanged', () => {
    const pinnedProtocols = [
      ['bayn.jev.protocol.v44', 'a6b1d3f53ffefeb407e82c2821c7843f4ff0c952ff66ebf714d30aa24f6257f1'],
      ['bayn.jev.protocol.v45', '462f3486a769f1cc5bfe17f8bde9f81c61213aee24ff4bf0230c56160ccf6dde'],
      ['bayn.jev.protocol.v46', 'd066459dba810cb630f2dc5047a2130775a44662a1f8c989ac7edad60a3f6adb'],
      ['bayn.jev.protocol.v47', '97a75374f8c33e8f88b69c4cec89a3e1d2dbb046d4cb6f653c7b09da66e9a8b6'],
      ['bayn.jev.protocol.v48', '035a19a6b6586e3ec39562c766da9bcf0749837780d4d5d31be79eb1a39f07b1'],
      ['bayn.jev.protocol.v49', '25b8842766f47968a77b9780804f9510c7c7ff6d68fde885d990a862806897cd'],
      ['bayn.jev.protocol.v50', '3d74ade257f5ee40ffbea5eabb2559542e103fa9c7c868e238dac7ff399bd62a'],
      ['bayn.jev.protocol.v51', 'e4fab8ad4eb2409bad9b248c1e45aba822d0c60b37bf4a9cc8d2bdc7cf4c317b'],
      ['bayn.jev.protocol.v52', 'e89d7028e0fc7f0e3f74a488cfef458eeee297ad69e933336d772ba031c11f40'],
      ['bayn.jev.protocol.v53', 'c4451738ace3d10ad9b2a0a9def5de5b5672f3f4cf37c81abaf18e9c99c4f3a1'],
      ['bayn.jev.protocol.v54', 'c26a9e552267c4461ba84dbe2f6839d4b808ee271b39f20b5b1ca93adc06f6dd'],
    ] as const

    for (const [version, expectedHash] of pinnedProtocols) {
      const doc = jevDocumentsByVersion[version]
      const parameterHash = Result.getOrThrow(canonicalHashV1Result(doc))
      const protocolHash = Result.getOrThrow(
        makeStrategyProtocolHashResult({
          name: 'jev',
          behaviorHash: jevBehaviorHash,
          parameterHash,
          parameterSchemaVersion: doc.schemaVersion,
        }),
      )
      expect(protocolHash).toBe(expectedHash)
    }

    expect(candidateJevProtocolV51Identity.protocolHash).toBe(
      'e4fab8ad4eb2409bad9b248c1e45aba822d0c60b37bf4a9cc8d2bdc7cf4c317b',
    )
    expect(candidateJevProtocolV52Identity.protocolHash).toBe(
      'e89d7028e0fc7f0e3f74a488cfef458eeee297ad69e933336d772ba031c11f40',
    )
    expect(candidateJevProtocolV53Identity.protocolHash).toBe(
      'c4451738ace3d10ad9b2a0a9def5de5b5672f3f4cf37c81abaf18e9c99c4f3a1',
    )
    expect(candidateJevProtocolV54Identity.protocolHash).toBe(
      'c26a9e552267c4461ba84dbe2f6839d4b808ee271b39f20b5b1ca93adc06f6dd',
    )
    expect(v47EquityPolicyHash).toBe('e383ebd01d19bd02b56ffd4283e4e0c4b3e3412fc3443cea7089fce8dd60df7e')
    expect(v51EquityPolicyHash).toBe('53c580ba1bd4498a0254ff131940f6410fa39bbdf170901c8894cab7089d1c6d')
    expect(v52EquityPolicyHash).toBe('25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f')
    expect(v53EquityPolicyHash).toBe('4f8dc13a1fa5d0aeaa57d5dcfd4a631c11fc93c955d489a506516aa8724435f6')
    expect(v54EquityPolicyHash).toBe('02ec5af8042ffa54fa1548d6f9f54e5ef1a5d987903fbb22e8c82cca49d5160d')
  })
})
