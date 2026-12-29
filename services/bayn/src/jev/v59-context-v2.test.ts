import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import {
  bucketStopToVolatility,
  bucketTapeContinuity,
  bucketV59ContextV2LiquidityTier,
  buildV59ContextV2Request,
  buildWallClockVisibleWindow,
  computeCandleHeightPx,
  computeCorridorOverlapFraction,
  computeVolatilityCalibratedExcursionBps,
  decodeV59ContextV2Response,
  evaluateV59ContextV2ChoiceOrderInvariance,
  lintV59ContextV2Request,
  renderV59ContextV2CandidateRequest,
  reverseV59ContextV2ChoiceOptions,
  v59ContextV2Policy,
  v59ContextV2PolicyHash,
} from './v59-context-v2'
import { makeRollingObservation } from './v59-context-v2.test-support'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import {
  V59_XENON_QUESTION_NAMES,
  v59XenonJevCompletePolicyHash,
  v59XenonJevPolicyHash,
} from './v59-xenon-jev-questions'
import { prepareJevTradingSignalBatch, xenonV59RequestFromObservation } from './trading-signals'
import { ownJevObservation } from './observation'
import { JevBatchPlanVersion } from './batch'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'
import { makeV59Response } from './v59-xenon-cutover.test-support'

describe('v59-context-v2', () => {
  test('preserves v1 golden hashes and exposes distinct deterministic v2 policy hash', () => {
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(v59ContextV2PolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(v59ContextV2PolicyHash).not.toBe(v59XenonJevPolicyHash)
    expect(v59ContextV2Policy.visibleWindowCalendarMinutes).toBe(120)
    expect(v59ContextV2Policy.excursionAtr10Multiple).toBe(0.2)
  })

  test('computes volatility-calibrated excursion, consolidated-ADV liquidity tier, and stop-to-ATR buckets', () => {
    expect(Result.getOrThrow(computeVolatilityCalibratedExcursionBps(200, 120))).toBe(40)
    expect(Result.getOrThrow(computeVolatilityCalibratedExcursionBps(80, 120))).toBe(16)
    expect(Result.getOrThrow(computeVolatilityCalibratedExcursionBps(30, 120))).toBe(15)
    expect(Result.getOrThrow(computeVolatilityCalibratedExcursionBps(400, 60))).toBe(60)
    expect(Result.isFailure(computeVolatilityCalibratedExcursionBps(0, 100))).toBe(true)

    expect(bucketV59ContextV2LiquidityTier('NVDA')).toBe('DEEP_MEGA_CAP')
    expect(bucketV59ContextV2LiquidityTier('AAPL')).toBe('DEEP_MEGA_CAP')
    expect(bucketV59ContextV2LiquidityTier('UNKNOWN_SMALL')).toBe('THIN_SPARSE')

    expect(bucketStopToVolatility(60, 200)).toBe('TIGHT_VS_ATR')
    expect(bucketStopToVolatility(100, 200)).toBe('ALIGNED_VS_ATR')
    expect(bucketStopToVolatility(180, 200)).toBe('WIDE_VS_ATR')

    expect(bucketTapeContinuity(0, 31, 0, 120)).toBe('COMPLETE_CONTINUOUS')
    expect(bucketTapeContinuity(2, 31, 10, 120)).toBe('MINOR_GAPS')
    expect(bucketTapeContinuity(10, 31, 40, 120)).toBe('SPARSE_GAPS')
  })

  test('wall-clock 120m window preserves gaps and shifts calendar lookback start accurately', () => {
    const missing = new Set([62, 63, 64, 65, 66, 67, 68, 69, 70, 71])
    const barsByMinute = new Map<
      number,
      {
        readonly open: number
        readonly high: number
        readonly low: number
        readonly close: number
        readonly volume: number
      }
    >()
    for (let m = 0; m <= 90; m++) {
      if (missing.has(m)) continue
      barsByMinute.set(m, {
        open: 100 + m * 0.01,
        high: 100.1 + m * 0.01,
        low: 99.9 + m * 0.01,
        close: 100.05 + m * 0.01,
        volume: 1_000,
      })
    }
    const window = Result.getOrThrow(
      buildWallClockVisibleWindow({
        barsByMinute,
        signalMinute: 90,
        signalLookbackStartMinute: 60,
      }),
    )
    expect(window.visibleBars.length).toBe(81)
    expect(window.missingVisibleBars).toBe(10)
    expect(window.missingLookbackBars).toBe(10)
    expect(window.tapeContinuity).toBe('SPARSE_GAPS')
    expect(window.visibleBars[0]!.minuteBeforeWindowEnd).toBe(91)
    expect(window.visibleBars.at(-1)!.minuteBeforeWindowEnd).toBe(1)
  })

  test('xenonV59ContextChartV2 flag switches candidate request from v1 to v2 with role-aware catalyst prompt and passes lint/choice-order checks', () => {
    const { observation, payload, observedAt } = makeRollingObservation({
      minute: 90,
      missingMinutesBySymbol: {
        NVDA: new Set([62, 63, 64, 65, 66]),
      },
    })
    const contexts = Result.getOrThrow(xenonEntryOrdersWithFeatures(observation, { graceMinutes: 2 }))
    expect(contexts.length).toBeGreaterThan(0)
    const ctx = contexts[0]!

    const v1Input = Result.getOrThrow(xenonV59RequestFromObservation(observation, ctx))
    const v1Built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(v1Input.input))
    expect(v1Built.policyHash).toBe(v59XenonJevPolicyHash)
    expect(v1Built.context.contextVersion).toBeUndefined()

    const v2Flags = resolveBaynFeatureFlagsOverride({ xenonV59ContextChartV2: true })
    const v2Input = Result.getOrThrow(
      xenonV59RequestFromObservation(observation, ctx, undefined, undefined, { featureFlags: v2Flags }),
    )
    const v2Built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(v2Input.input, { featureFlags: v2Flags }))
    expect(v2Built.policyHash).toBe(v59ContextV2PolicyHash)
    expect(v2Built.context.contextVersion).toBe('v2')
    expect(v2Built.jevRequestHash).not.toBe(v1Built.jevRequestHash)
    expect(v2Built.chartHash).not.toBe(v1Built.chartHash)

    // Even without passing featureFlags, sealed contextVersion:'v2' reproduces v2 deterministically on replay.
    const v2Replayed = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(v2Input.input))
    expect(v2Replayed.jevRequestHash).toBe(v2Built.jevRequestHash)
    expect(v2Replayed.chartHash).toBe(v2Built.chartHash)
    expect(v2Replayed.policyHash).toBe(v59ContextV2PolicyHash)

    // Lint + choice-order invariance on built v2 request
    const v2Req = v2Built.jevRequest as Parameters<typeof reverseV59ContextV2ChoiceOptions>[0]
    expect(lintV59ContextV2Request(v2Req)).toEqual([])
    const reversed = Result.getOrThrow(reverseV59ContextV2ChoiceOptions(v2Req))
    const origRegimeKeys = Object.keys(v2Req.questions[V59_XENON_QUESTION_NAMES.tapeRegime]!.criteria)
    const revRegimeKeys = Object.keys(reversed.request.questions[V59_XENON_QUESTION_NAMES.tapeRegime]!.criteria)
    expect(revRegimeKeys).toEqual([...origRegimeKeys].reverse())
    const fwdRaw = makeV59Response(v2Req as unknown as Parameters<typeof makeV59Response>[0])
    const revRaw = makeV59Response(reversed.request as unknown as Parameters<typeof makeV59Response>[0])
    const fwdDecoded = Result.getOrThrow(decodeV59ContextV2Response(v2Req, fwdRaw))
    const revDecoded = Result.getOrThrow(decodeV59ContextV2Response(reversed.request, revRaw))
    const invariance = Result.getOrThrow(evaluateV59ContextV2ChoiceOrderInvariance(v2Req, fwdDecoded, revDecoded))
    expect(invariance.allPassed).toBe(true)

    // Batch questionSetHash switches to v59ContextV2PolicyHash when flag is enabled, and remains v59XenonJevPolicyHash when false
    const owned = Result.getOrThrow(ownJevObservation(payload))
    const expiresAt = new Date(Date.parse(observedAt) + observation.protocol.inferenceValidityMs).toISOString()
    const v1Batch = Result.getOrThrow(prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8))
    const v2Batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(owned, expiresAt, JevBatchPlanVersion.V8, { featureFlags: v2Flags }),
    )
    expect(v1Batch.plan.questionSetHash).toBe(v59XenonJevPolicyHash)
    expect(v2Batch.plan.questionSetHash).toBe(v59ContextV2PolicyHash)

    // Render helper directly validates geometry metrics
    const calendar = observation.snapshot.manifest.calendar
    if (isContinuousMarket(calendar)) throw new Error('expected equity calendar')
    const openMs = Date.parse(
      regularEquitySessions(calendar).find((s) => s.date === observation.snapshot.manifest.sessionDate)!.openAt,
    )
    const byMinute = new Map<number, (typeof observation.snapshot.bars)[number]>()
    for (const bar of observation.snapshot.bars) {
      if (bar.symbol !== ctx.order.symbol || !bar.final) continue
      const m = (Date.parse(bar.eventAt) - openMs) / 60_000
      if (Number.isInteger(m) && m >= 0 && m <= ctx.signalMinute) byMinute.set(m, bar)
    }
    const win = Result.getOrThrow(
      buildWallClockVisibleWindow({
        barsByMinute: byMinute,
        signalMinute: ctx.signalMinute,
        signalLookbackStartMinute: ctx.signalLookbackStartMinute,
      }),
    )
    const rendered = Result.getOrThrow(
      renderV59ContextV2CandidateRequest({
        features: v2Built.context.featureInputs,
        visibleBars: win.visibleBars,
        priorBars: [],
        visibleSessionVwap: win.visibleSessionVwap,
        lookbackStartIndex: win.lookbackStartIndex,
        lookbackEndIndex: win.lookbackEndIndex,
        tapeContinuity: win.tapeContinuity,
      }),
    )
    expect(computeCandleHeightPx(rendered.projection)).toBeGreaterThan(0)
    const excursionPrice =
      rendered.referencePrice * (1 + ((ctx.order.side === 'LONG' ? 1 : -1) * rendered.excursionBps) / 10_000)
    expect(
      computeCorridorOverlapFraction(win.visibleBars, rendered.referencePrice, excursionPrice, ctx.order.side),
    ).toBeGreaterThanOrEqual(0)
    expect(rendered.request.questions[V59_XENON_QUESTION_NAMES.catalystConfirmed]).toBeDefined()

    // Role-aware catalyst prompt differs for COUNTER_HEDGE vs DIRECTIONAL_CORE
    const hedgeReq = Result.getOrThrow(
      buildV59ContextV2Request({
        features: { ...v2Built.context.featureInputs, tag: 'F1_MEGA_HEDGE', side: 'SHORT' },
        pngBase64: rendered.request.assets[rendered.assetKey]!.data_base64,
        tapeContinuity: 'COMPLETE_CONTINUOUS',
      }),
    )
    expect(hedgeReq.request.questions[V59_XENON_QUESTION_NAMES.catalystConfirmed]!.instructions.question).toContain(
      'short hedge',
    )
  })
})
