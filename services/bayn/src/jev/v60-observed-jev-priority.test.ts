import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { RiskOutcome } from '../execution/contracts'
import { defaultBaynFeatureFlags, type BaynFeatureFlags } from '../feature-flags'
import { quantityScale } from '../quantity'
import { strictParseOptions } from '../schemas'
import {
  decideJevEntry,
  JevEntryTargetSchema,
  prepareJevDecisionEvidence,
  withVerifiedJevTargetCapture,
} from './decision'
import { entryCapacity } from './entry-capacity'
import { candidateJevProtocolV59Document } from './protocol'
import { rollingEntryRejection } from './rolling-entry-confirmation'
import { compileJevEntry } from './runtime'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  evaluateV59XenonJevFilter,
  type V59XenonAnswer,
  type V59XenonJevRequest,
  type V59XenonJevResponse,
} from './v59-xenon-jev-questions'
import { selectFundedXenonBasket } from './xenon-basket'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_ON_FLAGS as OBSERVED_1X_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS as OBSERVED_3X_FLAGS,
  type ScaleFixtureOptions,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'

const HIGH_QUALITY = {
  catalyst: 0.96,
  excursion: 0.95,
  exhaustionChase: 0.03,
  adverseReversal: 0.03,
  brokenTape: 0.02,
  scoreProbs: { '0': 0.0, '1': 0.01, '2': 0.04, '3': 0.25, '4': 0.7 },
} as const

const BASE_QUALITY = {
  catalyst: 0.76,
  excursion: 0.75,
  exhaustionChase: 0.12,
  adverseReversal: 0.1,
  brokenTape: 0.08,
  scoreProbs: { '0': 0.02, '1': 0.04, '2': 0.22, '3': 0.56, '4': 0.16 },
} as const

const MID_QUALITY = {
  catalyst: 0.86,
  excursion: 0.85,
  exhaustionChase: 0.06,
  adverseReversal: 0.06,
  brokenTape: 0.04,
  scoreProbs: { '0': 0.01, '1': 0.02, '2': 0.1, '3': 0.45, '4': 0.42 },
} as const

const withAnswerConfidence = (response: V59XenonJevResponse, confidence: number): V59XenonJevResponse => {
  const answers: Record<string, V59XenonAnswer> = {}
  for (const [name, answer] of Object.entries(response.answers)) {
    answers[name] = answer.type === 'score' || answer.type === 'choice' ? { ...answer, confidence } : answer
  }
  return { ...response, answers }
}

const buildCustomBatch = (
  fixture: ReturnType<typeof makeScaleFixture>,
  featureFlags: BaynFeatureFlags,
  responseFor: (symbol: string, request: V59XenonJevRequest) => unknown,
) => buildBatchResultForFixture(fixture, featureFlags, { responseFor })

const p2OrderSymbols = (fixture: ReturnType<typeof makeScaleFixture>, featureFlags: BaynFeatureFlags) => {
  const plan = Result.getOrThrow(
    evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags }),
  )
  return plan.fullOriginatingOrders
    .filter((o) => o.action === 'ENTER')
    .map((o) => ({ symbol: o.symbol, tag: o.tag, side: o.side }))
}

const assertColdReplayAndCompile = async (
  fixture: ReturnType<typeof makeScaleFixture>,
  target: Result.Result.Success<ReturnType<typeof decideJevEntry>>,
  featureFlags: BaynFeatureFlags,
  alternateSymbol: string,
  checkExecDoc = false,
) => {
  const cold = JSON.parse(JSON.stringify(target)) as Record<string, unknown>
  expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(cold))).toBe(true)

  const tampered = { ...cold, selectedSymbols: [alternateSymbol] }
  const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt)
  const compiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, pricing, { featureFlags }))
  expect(compiled.decision.selectedSymbols).toEqual(target.selectedSymbols)

  const decodedTampered = Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(tampered)
  if (Result.isSuccess(decodedTampered)) {
    expect(
      Result.isFailure(compileJevEntry(decodedTampered.success, fixture.snapshot, pricing, { featureFlags })),
    ).toBe(true)
  }

  if (checkExecDoc) {
    const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
    expect(doc.targetPlan.intentTargets.map((t) => t.symbol)).toEqual(target.selectedSymbols)
  }
}

const assertFundedShare = async (
  fixture: ReturnType<typeof makeScaleFixture>,
  batch: Awaited<ReturnType<typeof buildCustomBatch>>,
  featureFlags: BaynFeatureFlags,
  symbol: string,
  side: 'LONG' | 'SHORT',
) => {
  const evidence = Result.getOrThrow(prepareJevDecisionEvidence(batch.prepared, batch.batchResult, batch.decidedAt))
  const target = Result.getOrThrow(decideJevEntry(evidence, { featureFlags }))
  expect(target.selectedSymbols).toEqual([symbol])
  expect(Math.sign(target.targetWeights[symbol]!)).toBe(side === 'SHORT' ? -1 : 1)
  const cold = withVerifiedJevTargetCapture(() =>
    Schema.decodeUnknownResult(JevEntryTargetSchema, strictParseOptions)(JSON.parse(JSON.stringify(target))),
  )
  const replay = Result.getOrThrow(cold.result)
  expect(cold.capture.source?.plan.batchId).toBe(batch.plan.batchId)
  const pricing = fixture.makePricingSnapshot([symbol], replay.decidedAt)
  const compiled = Result.getOrThrow(compileJevEntry(replay, fixture.snapshot, pricing, { featureFlags }))
  const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
  expect(doc.dispatchable).toBe(true)
  expect(doc.deltaRisk.map((risk) => risk.evaluation.decision.outcome)).toEqual([RiskOutcome.Approved])
  expect(doc.targetPlan.intentTargets.map((t) => [t.symbol, t.side, t.quantityAtoms])).toEqual([
    [symbol, side === 'SHORT' ? 'SELL' : 'BUY', quantityScale.toString()],
  ])
  return target
}

const OBSERVED_P2_DISPERSION = (short: boolean) => ({
  defaultRetBps: short ? -15 : 15,
  retBpsBySymbol: short ? { IWM: -25, QQQ: -55, AMD: -80, MSFT: -75 } : { IWM: 25, QQQ: 55, AMD: 80, MSFT: 75 },
})

describe('V60 Jev evidence priority through basket funding', () => {
  for (const [label, featureFlags] of [
    ['1x', OBSERVED_1X_FLAGS],
    ['3x', OBSERVED_3X_FLAGS],
  ] as const) {
    test.each(['LONG', 'SHORT'] as const)(
      `funds the strongest independent %s leg with one share of capacity through final grace (${label})`,
      async (side) => {
        const short = side === 'SHORT'
        const options = {
          minute: 60,
          decliningP2: short,
          shortAllowed: short,
          ...OBSERVED_P2_DISPERSION(short),
          // One share near $100, including the short's 150% collateral, but never two.
          buyingPowerMicros: short ? '160000000' : '110000000',
        }
        const initial = makeScaleFixture(options)
        const [first, second, etf] = p2OrderSymbols(initial, featureFlags)
        expect(etf?.tag).toBe('P2_MID_ETF')
        const held = first!.symbol
        const best = etf!.symbol
        const grace = makeScaleFixture({
          ...options,
          minute: 62,
          xenonFilledSymbols: [held],
          heldPositions: [
            {
              symbol: held,
              quantityAtoms: ((short ? -50n : 50n) * quantityScale).toString(),
              marketPriceMicros: short ? '99200000' : '100800000',
              stopPriceMicros: short ? '100700000' : '99300000',
              stopLimitPriceMicros: short ? '101200000' : '98800000',
              profitLimitPriceMicros: short ? '95200000' : '104800000',
            },
          ],
        })
        for (const fixture of [initial, grace]) {
          const batch = await buildCustomBatch(fixture, featureFlags, (symbol, req) =>
            makeV59Response(req, symbol === best ? HIGH_QUALITY : BASE_QUALITY),
          )
          const requested = fixture === initial ? [held, second!.symbol, best] : [second!.symbol, best]
          expect(batch.calledSymbols).toEqual(requested.toSorted())
          const target = await assertFundedShare(fixture, batch, featureFlags, best, side)
          expect(target.entryPlanRejections).toEqual(
            Object.fromEntries(
              requested.filter((symbol) => symbol !== best).map((symbol) => [symbol, 'NO_FUNDED_CANDIDATES']),
            ),
          )
        }
      },
    )

    test.each(['LONG', 'SHORT'] as const)(
      `checks each %s leg at final grace before it can displace a confirmed peer (${label})`,
      async (side) => {
        const short = side === 'SHORT'
        const options = {
          minute: 62,
          shortAllowed: short,
          decliningP2: short,
          decliningStart: 100.2,
          ...OBSERVED_P2_DISPERSION(short),
          buyingPowerMicros: short ? '160000000' : '110000000',
        }
        const initial = makeScaleFixture({ ...options, minute: 60 })
        const [first, second, etf] = p2OrderSymbols(initial, featureFlags)
        const best = etf!.symbol
        const peer = second!.symbol
        const answers = (symbol: string, req: V59XenonJevRequest) =>
          makeV59Response(req, symbol === best ? HIGH_QUALITY : symbol === peer ? MID_QUALITY : BASE_QUALITY)
        // Fade the leading ETF leg back toward the market factor so its net residual fails.
        const faded = short ? 100.18 : 100.02
        const fixture = makeScaleFixture({ ...options, graceCloses: { [best]: faded } })
        const batch = await buildCustomBatch(fixture, featureFlags, answers)
        const target = await assertFundedShare(fixture, batch, featureFlags, peer, side)
        expect(rollingEntryRejection(target, fixture.snapshot)).toBeUndefined()
        expect(batch.calledSymbols).toEqual([first!.symbol, peer].toSorted())
        expect(target.entryPlanRejections[best]).toBeUndefined()

        const allFaded = makeScaleFixture({
          ...options,
          graceCloses: { [best]: faded, [peer]: faded, [first!.symbol]: faded },
        })
        const expired = await buildCustomBatch(allFaded, featureFlags, answers)
        expect(expired.calledSymbols).toEqual([])
        expect(Result.getOrThrow(decideJevEntry(expired.evidence, { featureFlags })).selectedSymbols).toEqual([])
      },
    )

    test.each(['LONG', 'SHORT'] as const)(
      `does not discard a stronger %s leg to retain two weaker orders (${label})`,
      async (side) => {
        const short = side === 'SHORT'
        const fixture = makeScaleFixture({
          minute: 60,
          decliningP2: short,
          shortAllowed: short,
          ...OBSERVED_P2_DISPERSION(short),
          buyingPowerMicros: short ? '500000000' : '350000000',
        })
        const [first, second, etf] = p2OrderSymbols(fixture, featureFlags)
        const verdict = async (overrides: Parameters<typeof makeV59Response>[1]) => {
          const batch = await buildCustomBatch(fixture, featureFlags, (symbol, request) =>
            makeV59Response(
              request,
              symbol === etf!.symbol ? overrides : symbol === second!.symbol ? MID_QUALITY : BASE_QUALITY,
            ),
          )
          return Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags }))
        }
        const positive = await verdict(HIGH_QUALITY)
        expect(positive.selectedSymbols).toEqual([etf!.symbol])
        expect(positive.entryPlanRejections).toEqual({ [first!.symbol]: 'NO_FUNDED_CANDIDATES' })
        for (const readings of [{ catalyst: 0.07 }, { catalyst: 0.45, excursion: 0.5 }]) {
          const rejected = await verdict({ ...HIGH_QUALITY, ...readings })
          expect(rejected.selectedSymbols).toEqual([second!.symbol])
          expect(rejected.entryPlanRejections).toEqual({ [etf!.symbol]: 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' })
          expect(rejected.targetWeights[etf!.symbol]).toBe(0)
        }
      },
    )

    test(`funds a complete F3 pair, never an orphan, and finishes it on the last tick (${label})`, async () => {
      const opening = {
        minute: 1,
        trending: false,
        flatWithDrift: 'up',
        initialHalfSpreadUsd: 0.02,
        barVolume: 50_000,
        buyingPowerMicros: '300000000',
      } as const
      const fixture = makeScaleFixture(opening)
      const orders = p2OrderSymbols(fixture, featureFlags)
      const long = orders.find((order) => order.tag === 'F3_W1A_L')!.symbol
      const short = orders.findLast((order) => order.tag === 'F3_W1A_S')!.symbol
      const answers = (symbol: string, req: V59XenonJevRequest) =>
        makeV59Response(req, symbol === long || symbol === short ? HIGH_QUALITY : BASE_QUALITY)

      const batch = await buildCustomBatch(fixture, featureFlags, answers)
      expect(batch.calledSymbols).toHaveLength(4)
      const target = await assertFundedShare(fixture, batch, featureFlags, long, 'LONG')
      expect(target.entryPlanRejections).toEqual(
        Object.fromEntries(
          batch.calledSymbols.filter((s) => s !== long && s !== short).map((s) => [s, 'NO_FUNDED_CANDIDATES']),
        ),
      )
      const oneLeg = makeScaleFixture({ ...opening, buyingPowerMicros: '160000000' })
      const unfunded = await buildCustomBatch(oneLeg, featureFlags, answers)
      expect(Result.getOrThrow(decideJevEntry(unfunded.evidence, { featureFlags })).selectedSymbols).toEqual([])

      const lastTick = { ...opening, minute: 3, buyingPowerMicros: '190000000' }
      const fresh = await buildCustomBatch(makeScaleFixture(lastTick), featureFlags, answers)
      expect(fresh.calledSymbols).toEqual([])
      const retry = makeScaleFixture({
        ...lastTick,
        xenonFilledSymbols: [long],
        heldPositions: [
          {
            symbol: long,
            quantityAtoms: quantityScale.toString(),
            marketPriceMicros: '100290000',
            stopPriceMicros: '98700000',
            stopLimitPriceMicros: '98200000',
            profitLimitPriceMicros: '104000000',
          },
        ],
      })
      const completion = await buildCustomBatch(retry, featureFlags, answers)
      expect(completion.calledSymbols).toEqual(
        orders
          .filter((o) => o.side === 'SHORT')
          .map((o) => o.symbol)
          .toSorted(),
      )
      await assertFundedShare(retry, completion, featureFlags, short, 'SHORT')
    })

    test(`paired LONG swap selects highest compositeQualityMicros across core and ETF legs (${label})`, async () => {
      const fixture = makeScaleFixture({ minute: 60, shortAllowed: false, ...OBSERVED_P2_DISPERSION(false) })
      const planned = p2OrderSymbols(fixture, featureFlags)
      expect(planned).toHaveLength(3)
      expect(planned.every((o) => o.tag.startsWith('P2_MID'))).toBe(true)
      const [first, second, third] = planned.map((o) => o.symbol) as [string, string, string]
      expect(planned[2]!.tag).toBe('P2_MID_ETF')

      const batchSecondBest = await buildCustomBatch(fixture, featureFlags, (sym, req) =>
        makeV59Response(req, sym === second ? HIGH_QUALITY : sym === third ? MID_QUALITY : BASE_QUALITY),
      )
      const targetSecond = Result.getOrThrow(decideJevEntry(batchSecondBest.evidence, { featureFlags }))
      expect(targetSecond.selectedSymbols).toEqual([second])
      expect(targetSecond.targetWeights[second]!).toBeGreaterThan(0)
      expect(BigInt(targetSecond.exitPolicy.plans[second]!.maximumQuantityAtoms) / quantityScale).toBeGreaterThan(0n)
      await assertColdReplayAndCompile(fixture, targetSecond, featureFlags, first, true)

      const batchFirstBest = await buildCustomBatch(fixture, featureFlags, (sym, req) =>
        makeV59Response(req, sym === first ? HIGH_QUALITY : sym === third ? MID_QUALITY : BASE_QUALITY),
      )
      const targetFirst = Result.getOrThrow(decideJevEntry(batchFirstBest.evidence, { featureFlags }))
      expect(targetFirst.selectedSymbols).toEqual([first])
      expect(targetFirst.targetWeights[first]!).toBeGreaterThan(0)
      await assertColdReplayAndCompile(fixture, targetFirst, featureFlags, second)

      const batchEtfBest = await buildCustomBatch(fixture, featureFlags, (sym, req) =>
        makeV59Response(req, sym === third ? HIGH_QUALITY : BASE_QUALITY),
      )
      const targetEtf = Result.getOrThrow(decideJevEntry(batchEtfBest.evidence, { featureFlags }))
      expect(targetEtf.selectedSymbols).toEqual([third])
      expect(targetEtf.targetWeights[third]!).toBeGreaterThan(0)
      await assertColdReplayAndCompile(fixture, targetEtf, featureFlags, first)
    })

    test(`paired SHORT swap flips selected leg and preserves shortLiquidityGateDecisions (${label})`, async () => {
      const fixture = makeScaleFixture({
        minute: 180,
        decliningP2: true,
        shortAllowed: true,
        ...OBSERVED_P2_DISPERSION(true),
      })
      const planned = p2OrderSymbols(fixture, featureFlags)
      expect(planned).toHaveLength(3)
      expect(planned.every((o) => o.side === 'SHORT' && o.tag.startsWith('P2_MID'))).toBe(true)
      const [first, second] = planned.map((o) => o.symbol) as [string, string]

      const batchSecond = await buildCustomBatch(fixture, featureFlags, (sym, req) =>
        makeV59Response(req, sym === second ? HIGH_QUALITY : BASE_QUALITY),
      )
      const targetSecond = Result.getOrThrow(decideJevEntry(batchSecond.evidence, { featureFlags }))
      expect(targetSecond.selectedSymbols).toEqual([second])
      expect(targetSecond.targetWeights[second]!).toBeLessThan(0)
      expect(targetSecond.shortLiquidityGateDecisions?.map((d) => d.symbol)).toEqual([second])
      await assertColdReplayAndCompile(fixture, targetSecond, featureFlags, first)

      const batchFirst = await buildCustomBatch(fixture, featureFlags, (sym, req) =>
        makeV59Response(req, sym === first ? HIGH_QUALITY : BASE_QUALITY),
      )
      const targetFirst = Result.getOrThrow(decideJevEntry(batchFirst.evidence, { featureFlags }))
      expect(targetFirst.selectedSymbols).toEqual([first])
      expect(targetFirst.targetWeights[first]!).toBeLessThan(0)
      expect(targetFirst.shortLiquidityGateDecisions?.map((d) => d.symbol)).toEqual([first])
      await assertColdReplayAndCompile(fixture, targetFirst, featureFlags, second)
    })
  }

  test('ranks by compositeQualityMicros rather than raw answer confidence', async () => {
    const fixture = makeScaleFixture({ minute: 60, shortAllowed: false, ...OBSERVED_P2_DISPERSION(false) })
    const [first, second] = p2OrderSymbols(fixture, OBSERVED_1X_FLAGS).map((o) => o.symbol) as [string, string]

    const batch = await buildCustomBatch(fixture, OBSERVED_1X_FLAGS, (sym, req) =>
      sym === first
        ? withAnswerConfidence(makeV59Response(req, BASE_QUALITY), 0.99)
        : sym === second
          ? withAnswerConfidence(makeV59Response(req, HIGH_QUALITY), 0.65)
          : makeV59Response(req, BASE_QUALITY),
    )

    const dFirst = evaluateV59XenonJevFilter({
      admission: 'CONVICTION',
      request: batch.requestsBySymbol.get(first)!,
      rawResponse: batch.responsesBySymbol.get(first)!,
      symbol: first,
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    const dSecond = evaluateV59XenonJevFilter({
      admission: 'CONVICTION',
      request: batch.requestsBySymbol.get(second)!,
      rawResponse: batch.responsesBySymbol.get(second)!,
      symbol: second,
      tag: 'P2_MID_SEMI',
      side: 'LONG',
    })
    expect(dFirst.admitted).toBe(true)
    expect(dSecond.admitted).toBe(true)
    expect(dSecond.compositeQualityMicros).toBeGreaterThan(dFirst.compositeQualityMicros)

    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_1X_FLAGS }))
    expect(target.selectedSymbols).toEqual([second])
  })

  test('vetoed, low-quality, invalid, unfunded, and missing-evidence candidates cannot win', async () => {
    const longFixture = makeScaleFixture({ minute: 60, shortAllowed: false, ...OBSERVED_P2_DISPERSION(false) })
    const [lFirst, lSecond, lThird] = p2OrderSymbols(longFixture, OBSERVED_1X_FLAGS).map((o) => o.symbol) as [
      string,
      string,
      string,
    ]

    // Red-flag veto on lSecond with highest composite scores still loses to admitted lThird.
    const vetoBatch = await buildCustomBatch(longFixture, OBSERVED_1X_FLAGS, (sym, req) =>
      sym === lSecond
        ? makeV59Response(req, { ...HIGH_QUALITY, brokenTape: 0.95 })
        : sym === lThird
          ? makeV59Response(req, MID_QUALITY)
          : makeV59Response(req, BASE_QUALITY),
    )
    const vetoTarget = Result.getOrThrow(decideJevEntry(vetoBatch.evidence, { featureFlags: OBSERVED_1X_FLAGS }))
    expect(vetoTarget.entryPlanRejections[lSecond]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    expect(vetoTarget.selectedSymbols).toEqual([lThird])

    // Low-quality (below CONVICTION floor) cannot win in decideJevEntry.
    const lowQualityBatch = await buildCustomBatch(longFixture, OBSERVED_1X_FLAGS, (sym, req) => {
      if (sym === lSecond) return makeV59Response(req, { ...BASE_QUALITY, catalyst: 0.2, excursion: 0.2 })
      return makeV59Response(req, BASE_QUALITY)
    })
    const lowQualityTarget = Result.getOrThrow(
      decideJevEntry(lowQualityBatch.evidence, { featureFlags: OBSERVED_1X_FLAGS }),
    )
    expect(lowQualityTarget.entryPlanRejections[lSecond]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    expect(lowQualityTarget.selectedSymbols).toEqual([lFirst])

    // Wrong-model and malformed responses fail closed at the basket boundary.
    const longPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(longFixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_1X_FLAGS,
      }),
    )
    const longCap = entryCapacity(longFixture.owned.verified, { featureFlags: OBSERVED_1X_FLAGS })!
    const invalidBasket = Result.getOrThrow(
      selectFundedXenonBasket(
        longFixture.owned.verified,
        longCap,
        longPlan,
        (sym) => {
          const req = lowQualityBatch.requestsBySymbol.get(sym)
          if (req === undefined) return undefined
          if (sym === lFirst)
            return { request: req, rawResponse: makeV59Response(req, { ...HIGH_QUALITY, model: 'jev-1.14.0' }) }
          if (sym === lSecond) return { request: req, rawResponse: { malformed: true } }
          return { request: req, rawResponse: makeV59Response(req, BASE_QUALITY) }
        },
        { featureFlags: OBSERVED_1X_FLAGS },
      ),
    )
    expect(invalidBasket.entryPlanRejections[lFirst]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    expect(invalidBasket.entryPlanRejections[lSecond]).toBe('UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS')
    expect(invalidBasket.selected.map((s) => s.symbol)).toEqual([lThird])

    // Unfunded highest-quality SHORT cannot win (funding rejects non-ETB short after inference).
    const shortFixture = makeScaleFixture({
      minute: 180,
      decliningP2: true,
      shortAllowed: true,
      ...OBSERVED_P2_DISPERSION(true),
    })
    const shortPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(shortFixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_1X_FLAGS,
      }),
    )
    const [sFirst, sSecond, sThird] = shortPlan.fullOriginatingOrders
      .filter((o) => o.action === 'ENTER')
      .map((o) => o.symbol) as [string, string, string]
    const shortCap = entryCapacity(shortFixture.owned.verified, { featureFlags: OBSERVED_1X_FLAGS })!
    const unfundedShortObs = {
      ...shortFixture.owned.verified,
      equityShortEligibility: {
        ...shortFixture.owned.verified.equityShortEligibility,
        [sSecond]: {
          ...shortFixture.owned.verified.equityShortEligibility![sSecond]!,
          easyToBorrow: false,
        },
      },
    }
    const shortBatch = await buildCustomBatch(shortFixture, OBSERVED_1X_FLAGS, (sym, req) =>
      makeV59Response(req, sym === sSecond ? HIGH_QUALITY : sym === sThird ? MID_QUALITY : BASE_QUALITY),
    )
    const unfundedBasket = Result.getOrThrow(
      selectFundedXenonBasket(
        unfundedShortObs,
        shortCap,
        shortPlan,
        (sym) => {
          const req = shortBatch.requestsBySymbol.get(sym)
          const rawResponse = shortBatch.responsesBySymbol.get(sym)
          if (req === undefined || rawResponse === undefined) return undefined
          return { request: req, rawResponse }
        },
        { featureFlags: OBSERVED_1X_FLAGS },
      ),
    )
    expect(unfundedBasket.entryPlanRejections[sSecond]).toBe('NO_FUNDED_CANDIDATES')
    expect(unfundedBasket.selected.map((s) => s.symbol)).toEqual([sThird])
    expect(sFirst).toBeDefined()

    // Missing Jev evidence for all candidates selects nothing.
    const noEvidenceBasket = Result.getOrThrow(
      selectFundedXenonBasket(shortFixture.owned.verified, shortCap, shortPlan, () => undefined, {
        featureFlags: OBSERVED_1X_FLAGS,
      }),
    )
    expect(noEvidenceBasket.selected).toEqual([])
  })

  test('retains planner priority with observed ranking off and never invents capacity', async () => {
    for (const buyingPowerMicros of ['110000000', '90000000']) {
      const fixture = makeScaleFixture({ minute: 60, shortAllowed: false, buyingPowerMicros })
      const [first, , etf] = p2OrderSymbols(fixture, defaultBaynFeatureFlags)
      const batch = await buildCustomBatch(fixture, defaultBaynFeatureFlags, (symbol, req) =>
        makeV59Response(req, symbol === etf!.symbol ? HIGH_QUALITY : BASE_QUALITY),
      )
      const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: defaultBaynFeatureFlags }))
      expect(target.selectedSymbols).toEqual(buyingPowerMicros === '110000000' ? [first!.symbol] : [])
      expect(target.entryPlanRejections).toEqual(
        Object.fromEntries(
          batch.calledSymbols
            .filter((s) => !target.selectedSymbols.includes(s))
            .map((s) => [s, 'NO_FUNDED_CANDIDATES']),
        ),
      )
    }
  })

  test('ties and non-observed/non-P2 scopes preserve established planner priority', async () => {
    const fixture = makeScaleFixture({ minute: 60, shortAllowed: false, ...OBSERVED_P2_DISPERSION(false) })
    const [first, second, third] = p2OrderSymbols(fixture, OBSERVED_1X_FLAGS).map((o) => o.symbol) as [
      string,
      string,
      string,
    ]

    // Exact tie across all three keeps planner #1.
    const allTieBatch = await buildCustomBatch(fixture, OBSERVED_1X_FLAGS, (_sym, req) =>
      makeV59Response(req, MID_QUALITY),
    )
    expect(
      Result.getOrThrow(decideJevEntry(allTieBatch.evidence, { featureFlags: OBSERVED_1X_FLAGS })).selectedSymbols,
    ).toEqual([first])

    // Tie between second and third above first keeps planner order (second before third).
    const topTieBatch = await buildCustomBatch(fixture, OBSERVED_1X_FLAGS, (sym, req) =>
      makeV59Response(req, sym === first ? BASE_QUALITY : HIGH_QUALITY),
    )
    expect(
      Result.getOrThrow(decideJevEntry(topTieBatch.evidence, { featureFlags: OBSERVED_1X_FLAGS })).selectedSymbols,
    ).toEqual([second])

    // V60 P2 with xenonObservedRanking=false keeps planner #1 even when second has higher Jev quality.
    const flagOffBatch = await buildCustomBatch(fixture, defaultBaynFeatureFlags, (sym, req) =>
      makeV59Response(req, sym === second ? HIGH_QUALITY : BASE_QUALITY),
    )
    const [offFirst] = p2OrderSymbols(fixture, defaultBaynFeatureFlags).map((o) => o.symbol) as [string]
    expect(
      Result.getOrThrow(decideJevEntry(flagOffBatch.evidence, { featureFlags: defaultBaynFeatureFlags }))
        .selectedSymbols,
    ).toEqual([offFirst])

    // V59 P2 keeps planner #1 even when xenonObservedRanking=true is passed.
    const v59Fixture = makeScaleFixture({
      minute: 60,
      shortAllowed: false,
      protocolDocument: candidateJevProtocolV59Document,
    })
    const [v59First, v59Second] = p2OrderSymbols(v59Fixture, OBSERVED_1X_FLAGS).map((o) => o.symbol) as [string, string]
    const v59Batch = await buildCustomBatch(v59Fixture, OBSERVED_1X_FLAGS, (sym, req) =>
      makeV59Response(req, sym === v59Second ? HIGH_QUALITY : BASE_QUALITY),
    )
    expect(
      Result.getOrThrow(decideJevEntry(v59Batch.evidence, { featureFlags: OBSERVED_1X_FLAGS })).selectedSymbols,
    ).toEqual([v59First])

    // V60 F1 opening basket keeps F1_MEGA_HEDGE first.
    const f1Options = { minute: 1, shortAllowed: true, barVolume: 50_000 }
    const wide = p2OrderSymbols(makeScaleFixture(f1Options), OBSERVED_3X_FLAGS)
    expect(wide.some((o) => o.tag === 'F1_MEGA_HEDGE')).toBe(false)
    const f1Fixture = makeScaleFixture({ ...f1Options, initialHalfSpreadUsd: 0.01 })
    const f1Orders = p2OrderSymbols(f1Fixture, OBSERVED_3X_FLAGS)
    const f1Hedge = f1Orders.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const f1Batch = await buildCustomBatch(f1Fixture, OBSERVED_3X_FLAGS, (sym, req) =>
      makeV59Response(req, sym === f1Hedge.symbol ? BASE_QUALITY : HIGH_QUALITY),
    )
    expect(
      Result.getOrThrow(decideJevEntry(f1Batch.evidence, { featureFlags: OBSERVED_3X_FLAGS })).selectedSymbols,
    ).toEqual([f1Hedge.symbol])

    // V60 F3_W1A opening basket preserves existing F3 pair ordering.
    const f3Opts: ScaleFixtureOptions = {
      minute: 1,
      initialHalfSpreadUsd: 0.01,
      shortAllowed: true,
      trending: false,
      flatWithDrift: 'up',
      barVolume: 50_000,
    }
    const f3Fixture = makeScaleFixture(f3Opts)
    const f3Orders = p2OrderSymbols(f3Fixture, OBSERVED_3X_FLAGS)
    expect(f3Orders.some((o) => o.tag === 'F3_W1A_L')).toBe(true)
    const f3Short = f3Orders.find((o) => o.tag === 'F3_W1A_S')!
    const f3LongSymbols = f3Orders.filter((o) => o.tag === 'F3_W1A_L').map((o) => o.symbol)
    const f3Batch = await buildCustomBatch(f3Fixture, OBSERVED_3X_FLAGS, (sym, req) =>
      makeV59Response(req, sym === f3Short.symbol ? HIGH_QUALITY : BASE_QUALITY),
    )
    const f3Selected = Result.getOrThrow(decideJevEntry(f3Batch.evidence, { featureFlags: OBSERVED_3X_FLAGS }))
      .selectedSymbols[0]!
    expect(f3LongSymbols).toContain(f3Selected)
    expect(third).toBeDefined()
  })

  test('grace continuation skips held/pinned leg and selects highest-quality remaining candidate', async () => {
    const initialFixture = makeScaleFixture({ minute: 60, shortAllowed: false, ...OBSERVED_P2_DISPERSION(false) })
    const [first, second, third] = p2OrderSymbols(initialFixture, OBSERVED_1X_FLAGS).map((o) => o.symbol) as [
      string,
      string,
      string,
    ]
    const graceFixture = makeScaleFixture({
      minute: 61,
      shortAllowed: false,
      ...OBSERVED_P2_DISPERSION(false),
      xenonFilledSymbols: [second],
      heldPositions: [
        {
          symbol: second,
          quantityAtoms: (100n * quantityScale).toString(),
          marketPriceMicros: '100800000',
          stopPriceMicros: '99300000',
          stopLimitPriceMicros: '98800000',
          profitLimitPriceMicros: '104800000',
        },
      ],
    })
    const batch = await buildCustomBatch(graceFixture, OBSERVED_1X_FLAGS, (sym, req) =>
      makeV59Response(req, sym === third ? HIGH_QUALITY : sym === first ? BASE_QUALITY : HIGH_QUALITY),
    )
    const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_1X_FLAGS }))
    expect(target.selectedSymbols).toEqual([third])
    expect(target.selectedSymbols).not.toContain(second)
  })
})
