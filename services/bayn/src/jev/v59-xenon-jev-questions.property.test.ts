import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { checkProperty } from '../testing/property-test-support'
import { usdToNotionalMicros, type XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { renderXenonCandidateChart } from './annotated-chart-renderer'
import { prepareJevRequest } from './contract'
import { v52CandidateSymbols } from './v47-equity-policy'
import {
  V59_XENON_JEV_MODEL,
  V59_XENON_ORDER_TAGS,
  V59_XENON_QUESTION_NAMES,
  V59_XENON_SCORE_LEVEL_KEYS,
  applyV59BasketHedgePolicy,
  buildV59XenonJevRequest,
  decodeV59JevResponse,
  evaluateV59XenonJevFilter,
  lintV59XenonJevRequest,
  reverseV59ChoiceOptions,
  shrinkV59ScoreToMicros,
  v59XenonJevPolicy,
  type V59BasketHedgeMode,
  type V59XenonAnswer,
  type V59XenonFilterDecision,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
  type XenonDirection,
  type XenonFeatureInputs,
  type XenonOrderTag,
} from './v59-xenon-jev-questions'

const sampleChart = Result.getOrThrow(
  renderXenonCandidateChart(
    [
      { minuteBeforeWindowEnd: 3, open: 100, high: 101.2, low: 99.6, close: 100.8, volume: 25_000 },
      { minuteBeforeWindowEnd: 2, open: 100.8, high: 102.0, low: 100.5, close: 101.6, volume: 30_000 },
      { minuteBeforeWindowEnd: 1, open: 101.6, high: 102.4, low: 101.2, close: 102.1, volume: 28_000 },
    ],
    {
      referencePrice: 102.1,
      direction: 'LONG',
      stopPrice: 100.57,
      stopBps: 150,
      lookbackStartIndex: 0,
      lookbackEndIndex: 2,
    },
  ),
)

const directionArb: fc.Arbitrary<XenonDirection> = fc.constantFrom('LONG', 'SHORT')
const symbolArb = fc.constantFrom(...v52CandidateSymbols)
const tagArb: fc.Arbitrary<XenonOrderTag> = fc.constantFrom(...V59_XENON_ORDER_TAGS)

const featuresArb: fc.Arbitrary<XenonFeatureInputs> = fc.record({
  symbol: symbolArb,
  tag: tagArb,
  side: directionArb,
  rawSignalValue: fc.double({ min: -500, max: 500, noNaN: true, noDefaultInfinity: true }),
  atr10Bps: fc.double({ min: 0, max: 2_000, noNaN: true, noDefaultInfinity: true }),
  volScale: fc.double({ min: 0.05, max: 5, noNaN: true, noDefaultInfinity: true }),
  dvol10Usd: fc.double({ min: 0, max: 5_000_000_000, noNaN: true, noDefaultInfinity: true }),
  tobUsd: fc.double({ min: 0, max: 10_000_000, noNaN: true, noDefaultInfinity: true }),
  spreadBps: fc.double({ min: 0, max: 500, noNaN: true, noDefaultInfinity: true }),
  wideRecovered: fc.boolean(),
  stopBps: fc.double({ min: 15, max: 1_000, noNaN: true, noDefaultInfinity: true }),
})

const unitProbArb = fc.integer({ min: 0, max: 100 }).map((n) => n / 100)

const probVectorArb = <K extends string>(keys: readonly K[]): fc.Arbitrary<Record<K, number>> =>
  fc.array(fc.integer({ min: 0, max: 100 }), { minLength: keys.length, maxLength: keys.length }).map((weights) => {
    const total = weights.reduce((acc, w) => acc + w, 0)
    const safeWeights = total === 0 ? keys.map((_, idx) => (idx === 0 ? 1 : 0)) : weights
    const safeTotal = safeWeights.reduce((acc, w) => acc + w, 0)
    // Allocate integer basis points summing to exactly 10_000 to stay strictly within unit-mass bounds.
    const scaled = safeWeights.map((w) => Math.floor((w * 10_000) / safeTotal))
    let remainder = 10_000 - scaled.reduce((acc, v) => acc + v, 0)
    for (let i = 0; remainder > 0 && i < scaled.length; i++) {
      scaled[i] = (scaled[i] ?? 0) + 1
      remainder -= 1
    }
    const out = {} as Record<K, number>
    for (let i = 0; i < keys.length; i++) {
      out[keys[i]!] = (scaled[i] ?? 0) / 10_000
    }
    return out
  })

const argmaxKey = <K extends string>(probs: Record<K, number>, keys: readonly K[]): K => {
  let best = keys[0]!
  let bestVal = probs[best] ?? -1
  for (const key of keys) {
    const v = probs[key] ?? -1
    if (v > bestVal) {
      bestVal = v
      best = key
    }
  }
  return best
}

const REGIME_KEYS = ['orderly_directional', 'tight_compression', 'erratic_whipsaw', 'climactic_exhaustion'] as const
const VWAP_KEYS = ['aligned_favorable', 'aligned_adverse', 'pinned_neutral', 'slicing_whipsaw'] as const

const scoreAnswerArb = fc
  .record({
    probabilities: probVectorArb(V59_XENON_SCORE_LEVEL_KEYS),
    confidence: unitProbArb,
  })
  .map(({ probabilities, confidence }): V59XenonAnswer => {
    const score = Number(
      V59_XENON_SCORE_LEVEL_KEYS.reduce((sum, key) => sum + Number(key) * (probabilities[key] ?? 0), 0).toFixed(4),
    )
    return { type: 'score', score, confidence, probabilities }
  })

const validResponseArb: fc.Arbitrary<V59XenonJevResponse> = fc
  .record({
    chartIdentifiable: unitProbArb,
    tapeRegimeProbs: probVectorArb(REGIME_KEYS),
    tapeRegimeConf: unitProbArb,
    vwapIdentifiable: unitProbArb,
    vwapPostureProbs: probVectorArb(VWAP_KEYS),
    vwapPostureConf: unitProbArb,
    catalystConfirmed: unitProbArb,
    favorableExcursion: unitProbArb,
    exhaustionChase: unitProbArb,
    adverseReversal: unitProbArb,
    brokenTape: unitProbArb,
    directionalConviction: scoreAnswerArb,
    corridorClarity: scoreAnswerArb,
    tapeQuality: scoreAnswerArb,
  })
  .map((r) => ({
    model: V59_XENON_JEV_MODEL,
    answers: {
      [V59_XENON_QUESTION_NAMES.chartIdentifiable]: { type: 'noul', noul: r.chartIdentifiable },
      [V59_XENON_QUESTION_NAMES.tapeRegime]: {
        type: 'choice',
        choice: argmaxKey(r.tapeRegimeProbs, REGIME_KEYS),
        confidence: r.tapeRegimeConf,
        probabilities: r.tapeRegimeProbs,
      },
      [V59_XENON_QUESTION_NAMES.vwapIdentifiable]: { type: 'noul', noul: r.vwapIdentifiable },
      [V59_XENON_QUESTION_NAMES.vwapPosture]: {
        type: 'choice',
        choice: argmaxKey(r.vwapPostureProbs, VWAP_KEYS),
        confidence: r.vwapPostureConf,
        probabilities: r.vwapPostureProbs,
      },
      [V59_XENON_QUESTION_NAMES.catalystConfirmed]: { type: 'noul', noul: r.catalystConfirmed },
      [V59_XENON_QUESTION_NAMES.favorableExcursion]: { type: 'noul', noul: r.favorableExcursion },
      [V59_XENON_QUESTION_NAMES.exhaustionChase]: { type: 'noul', noul: r.exhaustionChase },
      [V59_XENON_QUESTION_NAMES.adverseReversal]: { type: 'noul', noul: r.adverseReversal },
      [V59_XENON_QUESTION_NAMES.brokenTape]: { type: 'noul', noul: r.brokenTape },
      [V59_XENON_QUESTION_NAMES.directionalConviction]: r.directionalConviction,
      [V59_XENON_QUESTION_NAMES.corridorClarity]: r.corridorClarity,
      [V59_XENON_QUESTION_NAMES.tapeQuality]: r.tapeQuality,
    },
    usage: { input_tokens: 1_000, output_tokens: 80 },
  }))

const basePreparedRequest = Result.getOrThrow(
  buildV59XenonJevRequest({
    features: {
      symbol: 'NVDA',
      tag: 'F1_DIR_SEMI',
      side: 'LONG',
      rawSignalValue: 35,
      atr10Bps: 220,
      volScale: 1.0,
      dvol10Usd: 1_500_000_000,
      tobUsd: 45_000,
      spreadBps: 1.5,
      wideRecovered: false,
      stopBps: 150,
    },
    pngBase64: sampleChart.dataBase64,
    pngHash: sampleChart.pngHash,
  }),
)

const makeEnterOrder = (
  symbol: string,
  side: XenonDirection,
  tag: XenonOrderTag,
  notionalUsd: number,
): XenonPlannedEnterOrder => ({
  action: 'ENTER',
  symbol,
  side,
  notionalUsd,
  notionalMicros: usdToNotionalMicros(notionalUsd),
  stopPrice: side === 'LONG' ? 98.5 : 101.5,
  maxHoldMinutes: 119,
  tag,
  bracketMicros: {
    entryLimitPriceMicros: 100_000_000n,
    stopPriceMicros: side === 'LONG' ? 98_500_000n : 101_500_000n,
    stopLimitPriceMicros: side === 'LONG' ? 98_300_000n : 101_700_000n,
    safetyTakeProfitPriceMicros: null,
    stopDistanceBps: 150,
  },
})

const makeFilterDecision = (
  symbol: string,
  tag: XenonOrderTag,
  side: XenonDirection,
  admitted: boolean,
  compositeQualityMicros: bigint,
): V59XenonFilterDecision => ({
  symbol,
  tag,
  side,
  admitted,
  rejectionReason: admitted ? null : 'MIDDLE_BAND_UNCERTAIN',
  tier: admitted ? 'STANDARD_CONVICTION' : null,
  catalystBand: admitted ? 'YES' : 'UNCERTAIN',
  excursionBand: 'YES',
  redFlagBand: 'NO',
  maxRedFlagMicros: 100_000n,
  maxScoreLowerTailMicros: 100_000n,
  compositeQualityMicros,
})

describe('v59 Xenon Jev property tests', () => {
  test('property: v59 Xenon request builder produces lint-clean canonical requests invariant to choice order', () => {
    checkProperty(
      'v59-request-canonical-and-lint',
      fc.property(featuresArb, (features) => {
        const built = Result.getOrThrow(
          buildV59XenonJevRequest({
            features,
            pngBase64: sampleChart.dataBase64,
            pngHash: sampleChart.pngHash,
          }),
        )
        expect(lintV59XenonJevRequest(built.request)).toEqual([])
        const prepared = Result.getOrThrow(prepareJevRequest(built.request))
        expect(built.canonicalHash).toBe(prepared.requestHash)
        expect(built.requestHash).toBe(prepared.requestHash)
        expect(built.questionCount).toBe(12)

        const reversed = Result.getOrThrow(reverseV59ChoiceOptions(built.request))
        expect(reversed.canonicalHash).toBe(built.canonicalHash)
        expect(reversed.requestHash).toBe(built.requestHash)
        expect(reversed.wireOrderHash).not.toBe(built.wireOrderHash)
      }),
    )
  })

  test('property: v59 Jev filter truth table is bounded and monotone in red-flag, lower-tail, and readability risk', () => {
    checkProperty(
      'v59-truth-table-bounds-and-monotonicity',
      fc.property(validResponseArb, unitProbArb, unitProbArb, (response, deltaRed, deltaRead) => {
        const decoded = decodeV59JevResponse(basePreparedRequest.request, response)
        expect(Result.isSuccess(decoded)).toBe(true)

        const decision = evaluateV59XenonJevFilter({
          request: basePreparedRequest.request,
          rawResponse: response,
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
        })

        expect(decision.compositeQualityMicros >= 0n && decision.compositeQualityMicros <= 1_000_000n).toBe(true)
        expect(decision.admitted).toBe(decision.rejectionReason === null)
        expect(decision.admitted).toBe(decision.tier !== null)

        // Exact hard-veto invariants
        if (decision.maxRedFlagMicros >= v59XenonJevPolicy.redFlagVetoAtLeastMicros) {
          expect(decision.admitted).toBe(false)
          expect(decision.rejectionReason).toBe('RED_FLAG_VETO')
        }

        const chartId = (response.answers[V59_XENON_QUESTION_NAMES.chartIdentifiable] as { noul: number }).noul
        if (
          decision.maxRedFlagMicros < v59XenonJevPolicy.redFlagVetoAtLeastMicros &&
          BigInt(Math.round(chartId * 1_000_000)) <= v59XenonJevPolicy.chartUnreadableAtMostMicros
        ) {
          expect(decision.admitted).toBe(false)
          expect(decision.rejectionReason).toBe('UNREADABLE_CHART')
        }

        // Monotonicity: raising a red flag never turns a rejection into an admission.
        const prevBroken = (response.answers[V59_XENON_QUESTION_NAMES.brokenTape] as { noul: number }).noul
        const worseRedFlag: V59XenonJevResponse = {
          ...response,
          answers: {
            ...response.answers,
            [V59_XENON_QUESTION_NAMES.brokenTape]: { type: 'noul', noul: Math.min(1, prevBroken + deltaRed) },
          },
        }
        const redDecision = evaluateV59XenonJevFilter({
          request: basePreparedRequest.request,
          rawResponse: worseRedFlag,
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
        })
        if (!decision.admitted) expect(redDecision.admitted).toBe(false)

        // Monotonicity: lowering chart readability never turns a rejection into an admission.
        const worseRead: V59XenonJevResponse = {
          ...response,
          answers: {
            ...response.answers,
            [V59_XENON_QUESTION_NAMES.chartIdentifiable]: { type: 'noul', noul: Math.max(0, chartId - deltaRead) },
          },
        }
        const readDecision = evaluateV59XenonJevFilter({
          request: basePreparedRequest.request,
          rawResponse: worseRead,
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
        })
        if (!decision.admitted && decision.rejectionReason === 'UNREADABLE_CHART') {
          expect(readDecision.admitted).toBe(false)
        }
      }),
    )
  })

  test('property: v59 Jev filter fails closed on adversarial or contradictory responses', () => {
    const mutationKindArb = fc.constantFrom(
      'wrong_model',
      'drop_question',
      'extra_question',
      'nan_noul',
      'oob_noul',
      'choice_argmax_mismatch',
      'choice_mass_drift',
      'score_expectation_contradiction',
      'score_missing_level',
      'non_object',
    )

    checkProperty(
      'v59-fail-closed-adversarial-responses',
      fc.property(validResponseArb, mutationKindArb, (base, kind) => {
        let mutated: unknown = base
        switch (kind) {
          case 'wrong_model':
            mutated = { ...base, model: 'jev-0.0.0-untrusted' }
            break
          case 'drop_question': {
            const { [V59_XENON_QUESTION_NAMES.brokenTape]: _omitted, ...rest } = base.answers
            mutated = { ...base, answers: rest }
            break
          }
          case 'extra_question':
            mutated = { ...base, answers: { ...base.answers, injected_extra: { type: 'noul', noul: 0.9 } } }
            break
          case 'nan_noul':
            mutated = {
              ...base,
              answers: {
                ...base.answers,
                [V59_XENON_QUESTION_NAMES.catalystConfirmed]: { type: 'noul', noul: Number.NaN },
              },
            }
            break
          case 'oob_noul':
            mutated = {
              ...base,
              answers: { ...base.answers, [V59_XENON_QUESTION_NAMES.catalystConfirmed]: { type: 'noul', noul: 1.05 } },
            }
            break
          case 'choice_argmax_mismatch':
            mutated = {
              ...base,
              answers: {
                ...base.answers,
                [V59_XENON_QUESTION_NAMES.tapeRegime]: {
                  type: 'choice',
                  choice: 'climactic_exhaustion',
                  confidence: 0.9,
                  probabilities: {
                    orderly_directional: 0.85,
                    tight_compression: 0.05,
                    erratic_whipsaw: 0.05,
                    climactic_exhaustion: 0.05,
                  },
                },
              },
            }
            break
          case 'choice_mass_drift':
            mutated = {
              ...base,
              answers: {
                ...base.answers,
                [V59_XENON_QUESTION_NAMES.tapeRegime]: {
                  type: 'choice',
                  choice: 'orderly_directional',
                  confidence: 0.9,
                  probabilities: {
                    orderly_directional: 0.5,
                    tight_compression: 0.05,
                    erratic_whipsaw: 0.05,
                    climactic_exhaustion: 0.05,
                  },
                },
              },
            }
            break
          case 'score_expectation_contradiction':
            mutated = {
              ...base,
              answers: {
                ...base.answers,
                [V59_XENON_QUESTION_NAMES.directionalConviction]: {
                  type: 'score',
                  score: 3.9,
                  confidence: 0.9,
                  probabilities: { '0': 0.7, '1': 0.2, '2': 0.05, '3': 0.03, '4': 0.02 },
                },
              },
            }
            break
          case 'score_missing_level':
            mutated = {
              ...base,
              answers: {
                ...base.answers,
                [V59_XENON_QUESTION_NAMES.tapeQuality]: {
                  type: 'score',
                  score: 2.0,
                  confidence: 0.8,
                  probabilities: { '0': 0.25, '1': 0.25, '2': 0.25, '3': 0.25 },
                },
              },
            }
            break
          case 'non_object':
            mutated = null
            break
        }

        const decision = evaluateV59XenonJevFilter({
          request: basePreparedRequest.request as V59XenonJevRequest,
          rawResponse: mutated,
          symbol: 'NVDA',
          tag: 'F1_DIR_SEMI',
          side: 'LONG',
        })
        expect(decision.admitted).toBe(false)
        expect(decision.rejectionReason).toBe('FAIL_CLOSED_API_ERROR')
      }),
    )
  })

  test('property: shrinkV59ScoreToMicros stays in [0, 1_000_000] and shrinks monotonically toward 500_000 as confidence falls', () => {
    checkProperty(
      'v59-score-shrinkage-bounds',
      fc.property(
        fc.double({ min: 0, max: 4, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        (score, c1, c2) => {
          const lo = Math.min(c1, c2)
          const hi = Math.max(c1, c2)
          const sLo = shrinkV59ScoreToMicros(score, lo)
          const sHi = shrinkV59ScoreToMicros(score, hi)
          expect(sLo >= 0n && sLo <= 1_000_000n).toBe(true)
          expect(sHi >= 0n && sHi <= 1_000_000n).toBe(true)
          const distLo = sLo >= 500_000n ? sLo - 500_000n : 500_000n - sLo
          const distHi = sHi >= 500_000n ? sHi - 500_000n : 500_000n - sHi
          expect(distLo <= distHi).toBe(true)
        },
      ),
    )
  })

  test('property: applyV59BasketHedgePolicy enforces hedge preservation, pairing, and notional caps across all basket topologies', () => {
    const modeArb: fc.Arbitrary<V59BasketHedgeMode> = fc.constantFrom(
      'STRICT_HEDGE_PRESERVING',
      'NET_CAPPED_HEDGE_PRESERVING',
      'INDEPENDENT_PER_LEG',
    )
    const basketKindArb = fc.constantFrom('F1', 'F3_W1A', 'P2_MID')

    checkProperty(
      'v59-basket-hedge-invariants',
      fc.property(
        basketKindArb,
        modeArb,
        directionArb,
        fc.integer({ min: 20_000, max: 250_000 }),
        fc.array(
          fc.record({
            admitted: fc.boolean(),
            notionalUsd: fc.integer({ min: 3_000, max: 40_000 }),
            qualityMicros: fc.bigInt({ min: 650_000n, max: 1_000_000n }),
          }),
          { minLength: 4, maxLength: 6 },
        ),
        (kind, mode, dir, equityUsd, legConfigs) => {
          const opposite: XenonDirection = dir === 'LONG' ? 'SHORT' : 'LONG'
          let orders: XenonPlannedEnterOrder[]
          if (kind === 'F1') {
            orders = [
              makeEnterOrder('NVDA', dir, 'F1_DIR_SEMI', legConfigs[0]!.notionalUsd),
              makeEnterOrder('SMH', dir, 'F1_DIR_SEMI', legConfigs[1]!.notionalUsd),
              makeEnterOrder('QQQ', dir, 'F1_DIR_ETF', legConfigs[2]!.notionalUsd),
              makeEnterOrder('MSFT', opposite, 'F1_MEGA_HEDGE', legConfigs[3]!.notionalUsd),
            ]
          } else if (kind === 'F3_W1A') {
            orders = [
              makeEnterOrder('NVDA', 'LONG', 'F3_W1A_L', legConfigs[0]!.notionalUsd),
              makeEnterOrder('AVGO', 'LONG', 'F3_W1A_L', legConfigs[1]!.notionalUsd),
              makeEnterOrder('AAPL', 'SHORT', 'F3_W1A_S', legConfigs[2]!.notionalUsd),
              makeEnterOrder('TSLA', 'SHORT', 'F3_W1A_S', legConfigs[3]!.notionalUsd),
            ]
          } else {
            orders = [
              makeEnterOrder('NVDA', dir, 'P2_MID_SEMI', legConfigs[0]!.notionalUsd),
              makeEnterOrder('SMH', dir, 'P2_MID_SEMI', legConfigs[1]!.notionalUsd),
              makeEnterOrder('QQQ', dir, 'P2_MID_ETF', legConfigs[2]!.notionalUsd),
            ]
          }

          const decisionsBySymbol: Record<string, V59XenonFilterDecision> = {}
          orders.forEach((order, i) => {
            const cfg = legConfigs[i]!
            decisionsBySymbol[order.symbol] = makeFilterDecision(
              order.symbol,
              order.tag,
              order.side,
              cfg.admitted,
              cfg.qualityMicros,
            )
          })

          const res = applyV59BasketHedgePolicy({
            orders,
            decisionsBySymbol,
            mode,
            equityUsd,
            minOrderNotionalUsd: 3_000,
          })

          const admittedSymbols = new Set(res.admittedOrders.map((o) => o.symbol))
          for (const order of orders) {
            if (!admittedSymbols.has(order.symbol)) {
              expect(res.droppedReasons[order.symbol]).toBeDefined()
            } else {
              expect(res.droppedReasons[order.symbol]).toBeUndefined()
              expect(order.notionalUsd).toBeGreaterThanOrEqual(3_000)
            }
          }

          if (mode === 'STRICT_HEDGE_PRESERVING') {
            expect(res.unhedgedEmitted).toBe(false)
            if (res.orphanHedgeDropped) {
              expect(res.admittedOrders).toEqual([])
            }
            if (kind === 'F1' && res.admittedOrders.length > 0) {
              const hedges = res.admittedOrders.filter((o) => o.tag === 'F1_MEGA_HEDGE')
              const dirs = res.admittedOrders.filter((o) => o.tag !== 'F1_MEGA_HEDGE')
              expect(hedges.length).toBeGreaterThan(0)
              expect(dirs.length).toBeGreaterThan(0)
              expect(hedges[0]!.notionalUsd).toBeLessThanOrEqual(orders[3]!.notionalUsd)
            }
            if (kind === 'F3_W1A') {
              const longs = res.admittedOrders.filter((o) => o.side === 'LONG')
              const shorts = res.admittedOrders.filter((o) => o.side === 'SHORT')
              expect(longs.length).toBe(shorts.length)
            }
          }

          if (mode === 'NET_CAPPED_HEDGE_PRESERVING' && kind === 'F1' && res.unhedgedEmitted) {
            const totalNotional = res.admittedOrders.reduce((s, o) => s + o.notionalUsd, 0)
            expect(totalNotional).toBeLessThanOrEqual(
              equityUsd * v59XenonJevPolicy.netCappedUnhedgedF1MaxEquityFraction + 0.05,
            )
          }
        },
      ),
    )
  })
})
