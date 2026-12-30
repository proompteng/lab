import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { canonicalHashV1Result } from '../hash'
import { makeJevBatchPlan, JevBatchPlanVersion, JevCandidatePlanStatus } from './batch'
import { prepareJevRequest } from './contract'
import {
  buildV60EntryExecutionContext,
  jevEntryEconomics,
  jevShortBreakEvenCoverAsk,
  jevShortBreakEvenCoverLimitPrice,
  jevV60EntryEconomics,
} from './entry-economics'
import { prepareClaimedEntry } from './entry-inference'
import { decodeEntryHandoff } from './entry-inference-evidence'
import { prepareEntryInferenceInput, type EntryInferenceInput } from './entry-inference-input'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV60OrderFlowIdentity,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  v60OrderFlowEquityPolicyHash,
} from './protocol'
import {
  prepareJevTradingSignalBatch,
  reproduceJevTradingSignalBatchEvidence,
  xenonV59RequestFromObservation,
} from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { makeV59Response } from './v59-xenon-cutover.test-support'
import {
  bucketXenonHoldingHorizon,
  bucketXenonV60SpreadCondition,
  buildXenonCandidateState,
  decodeV59JevResponse,
  evaluateV59XenonJevFilter,
  lintV59XenonJevRequest,
  resolveXenonV60SessionWindow,
} from './v59-xenon-jev-questions'
import {
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  makeXenonFeatureInputs,
  sampleXenonChart,
  xenonTestSession,
} from './xenon-observed.test-support'
import { OBSERVED_ON_FLAGS } from './xenon-risk.test-support'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'
import { extractV59CandidateAttribution } from '../../tools/jev/receipt-observability-pairing'

const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected JSON object')
  }
  return value as Record<string, unknown>
}

const calendarWithMinutes = (totalMinutes: number) => {
  const closeMinutesEt = 9 * 60 + 30 + totalMinutes
  const hh = String(Math.floor(closeMinutesEt / 60)).padStart(2, '0')
  const mm = String(closeMinutesEt % 60).padStart(2, '0')
  return Result.getOrThrow(
    normalizeMarketCalendarResult(
      [
        {
          date: xenonTestSession.sessionDate,
          session_open: '0930',
          session_close: `${hh}${mm}`,
          open: '09:30',
          close: `${hh}:${mm}`,
        },
      ],
      { start: xenonTestSession.sessionDate, end: xenonTestSession.sessionDate },
    ),
  )
}

const expectRejectedEverywhere = (input: EntryInferenceInput, label: string) => {
  expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(input)), `build: ${label}`).toBe(true)
  expect(Result.isFailure(prepareEntryInferenceInput(input)), `prepare: ${label}`).toBe(true)
}

describe('V60 side-aware entry economics and honest Jev System One state', () => {
  test('preserves all sealed V59/V60/order-flow protocol and mandate hashes byte-for-byte', () => {
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(v60OrderFlowEquityPolicyHash).toBe('e4379b47c0db32e01b6bb376a1c24b38d8bcd382d941833fe895e9fb2b3852c1')
    expect(candidateJevProtocolV60OrderFlowIdentity.parameterHash).toBe(
      '50138e53385cebdbadb8c0f20bac8f2611ef1255a6275f42500f15eacd204825',
    )
    expect(candidateJevProtocolV60OrderFlowIdentity.protocolHash).toBe(
      'd1a99ff4ca0bc68559b28197e59d17a96127c3ac6a9b17ada781cd490c41f95a',
    )
  })

  test('computes side-aware SHORT and LONG V60 entryEconomics with dated SEC/TAF/CAT fees and zero legacy cross-side keys', () => {
    const short2026 = Result.getOrThrow(
      jevV60EntryEconomics({
        feeAt: '2026-12-30T18:16:00.000Z',
        protocol: candidateJevProtocolV60OrderFlowDocument,
        symbol: 'MSFT',
        side: 'SHORT',
        bidMicros: 429_830_000n,
        askMicros: 430_176_000n,
        capitalMicros: '93000000000',
        preallocationPlannedNotionalMicros: 66_000_000_000n,
        maximumHoldingMinutes: 103,
        policyBaseHoldingMinutes: 149,
      }),
    )
    if (short2026 === null || short2026.side !== 'SHORT') throw new Error('Expected SHORT economics')
    expect(short2026.schemaVersion).toBe('bayn.v60-entry-economics.v1')
    expect(short2026.quantityBasis).toBe('PREALLOCATION_ESTIMATE_NOT_FINAL_ALLOCATION')
    expect(short2026.protocolMaxSymbolWeight).toBe(1.5)
    expect(short2026.preallocationEstimatedShares).toBeGreaterThan(0)
    expect(short2026.preallocationEstimatedShares).toBeLessThan(304)
    expect(short2026.feeSchedule.sellFeesApplyOn).toBe('ENTRY')
    expect(short2026.feeSchedule.tafSellPerShareMicros).toBe('0')
    expect(short2026.feeSchedule.secSellBps).toBe(0.206)
    expect(short2026.feeSchedule.catPerShareMicros).toBe('3')
    expect(short2026.holdingExitRequiredAskDropBps).toBeGreaterThan(0)
    expect(short2026.takeProfitRequiredAskDropBps).toBeGreaterThan(0)
    expect(short2026.holdingExitBreakEvenAskUsd).toBeLessThanOrEqual(short2026.takeProfitBreakEvenCoverLimitUsd)
    expect(short2026.estimatedRoundTripFeesUsd).toBeCloseTo(
      short2026.estimatedEntryFeesUsd + short2026.estimatedExitFeesAtBreakEvenUsd,
      6,
    )
    expect(short2026.horizonTruncated).toBe(true)
    expect(short2026.maximumEntryQuoteDriftBps).toBe(10)
    expect(short2026.maximumEntryLimitSlippageBps).toBe(10)
    for (const forbidden of [
      'holdingExitRequiredBidRiseBps',
      'holdingExitBreakEvenBidUsd',
      'takeProfitRequiredBidRiseBps',
      'takeProfitBreakEvenLimitUsd',
      'acquisitionCostMicros',
      'maximumEntryPriceUsd',
      'maximumEntryPriceMicros',
      'assumedEntryQuantity',
    ]) {
      expect(Object.hasOwn(short2026, forbidden), forbidden).toBe(false)
    }

    // Effective-dated TAF returns in 2027.
    const short2027 = Result.getOrThrow(
      jevV60EntryEconomics({
        feeAt: '2027-01-04T18:16:00.000Z',
        protocol: candidateJevProtocolV60OrderFlowDocument,
        symbol: 'MSFT',
        side: 'SHORT',
        bidMicros: 429_830_000n,
        askMicros: 430_176_000n,
        capitalMicros: '93000000000',
        preallocationPlannedNotionalMicros: 66_000_000_000n,
        maximumHoldingMinutes: 103,
        policyBaseHoldingMinutes: 149,
      }),
    )
    if (short2027 === null || short2027.side !== 'SHORT') throw new Error('Expected 2027 SHORT economics')
    expect(short2027.feeSchedule.tafSellPerShareMicros).toBe('195')
    expect(short2027.estimatedEntryFeesUsd).toBeGreaterThan(short2026.estimatedEntryFeesUsd)

    // Verify exact break-even helper bounds.
    const breakEvenAsk = Result.getOrThrow(
      jevShortBreakEvenCoverAsk({
        feeAt: '2026-12-30T18:16:00.000Z',
        protocol: candidateJevProtocolV60OrderFlowDocument,
        symbol: 'MSFT',
        quantityAtoms: BigInt(short2026.preallocationEstimatedQuantityAtoms),
        saleNetProceedsMicros: BigInt(short2026.saleNetProceedsMicros),
        upperAskMicros: BigInt(short2026.minimumEntryPriceMicros),
      }),
    )
    const breakEvenLimit = Result.getOrThrow(
      jevShortBreakEvenCoverLimitPrice({
        feeAt: '2026-12-30T18:16:00.000Z',
        protocol: candidateJevProtocolV60OrderFlowDocument,
        symbol: 'MSFT',
        quantityAtoms: BigInt(short2026.preallocationEstimatedQuantityAtoms),
        saleNetProceedsMicros: BigInt(short2026.saleNetProceedsMicros),
        upperLimitPriceMicros: BigInt(short2026.minimumEntryPriceMicros),
      }),
    )
    expect(breakEvenAsk).toBeLessThanOrEqual(breakEvenLimit)
    expect(breakEvenLimit).toBeLessThan(BigInt(short2026.minimumEntryPriceMicros))

    const long2026 = Result.getOrThrow(
      jevV60EntryEconomics({
        feeAt: '2026-12-30T18:16:00.000Z',
        protocol: candidateJevProtocolV60OrderFlowDocument,
        symbol: 'AMD',
        side: 'LONG',
        bidMicros: 119_990_000n,
        askMicros: 120_010_000n,
        capitalMicros: '93000000000',
        preallocationPlannedNotionalMicros: 36_000_000_000n,
        maximumHoldingMinutes: 149,
        policyBaseHoldingMinutes: 149,
      }),
    )
    if (long2026 === null || long2026.side !== 'LONG') throw new Error('Expected LONG economics')
    expect(long2026.feeSchedule.sellFeesApplyOn).toBe('EXIT')
    expect(long2026.horizonTruncated).toBe(false)
    expect(long2026.holdingExitRequiredBidRiseBps).toBeGreaterThan(0)
    for (const forbidden of [
      'holdingExitRequiredAskDropBps',
      'holdingExitBreakEvenAskUsd',
      'saleNetProceedsMicros',
      'initialCollateralMicros',
      'minimumEntryPriceUsd',
      'assumedEntryQuantity',
    ]) {
      expect(Object.hasOwn(long2026, forbidden), forbidden).toBe(false)
    }
  })

  test('buckets spread, horizon, and sessionWindow honestly without WIDE_RECOVERED on V60', () => {
    expect(bucketXenonV60SpreadCondition(1.2)).toBe('TIGHT')
    expect(bucketXenonV60SpreadCondition(5.0)).toBe('NORMAL')
    expect(bucketXenonV60SpreadCondition(8.05)).toBe('WIDE')
    expect(bucketXenonV60SpreadCondition(11.77)).toBe('WIDE')
    expect(bucketXenonV60SpreadCondition(15.01)).toBe('VERY_WIDE')

    expect(bucketXenonHoldingHorizon(149)).toBe('EXTENDED_HOLD')
    expect(bucketXenonHoldingHorizon(103)).toBe('MODERATE_HOLD')
    expect(bucketXenonHoldingHorizon(119)).toBe('MODERATE_HOLD')
    expect(bucketXenonHoldingHorizon(90)).toBe('MODERATE_HOLD')
    expect(bucketXenonHoldingHorizon(59)).toBe('SHORT_HOLD')
    expect(bucketXenonHoldingHorizon(35)).toBe('VERY_SHORT_HOLD')
    expect(bucketXenonHoldingHorizon(14)).toBe('VERY_SHORT_HOLD')

    expect(
      resolveXenonV60SessionWindow({
        tag: 'P2_MID_MEGA',
        signalMinute: 75,
        effectiveHoldMinutes: 149,
        policyBaseHoldMinutes: 149,
      }),
    ).toBe('LATE_MORNING')
    expect(
      resolveXenonV60SessionWindow({
        tag: 'P2_MID_MEGA',
        signalMinute: 150,
        effectiveHoldMinutes: 149,
        policyBaseHoldMinutes: 149,
      }),
    ).toBe('MIDDAY_SESSION')
    expect(
      resolveXenonV60SessionWindow({
        tag: 'P2_MID_MEGA',
        signalMinute: 226,
        effectiveHoldMinutes: 103,
        policyBaseHoldMinutes: 149,
      }),
    ).toBe('AFTERNOON_SESSION')
    expect(
      resolveXenonV60SessionWindow({
        tag: 'P2_MID_MEGA',
        signalMinute: 270,
        effectiveHoldMinutes: 59,
        policyBaseHoldMinutes: 149,
      }),
    ).toBe('AFTERNOON_SESSION')
    expect(
      resolveXenonV60SessionWindow({
        tag: 'P2_MID_MEGA',
        signalMinute: 315,
        effectiveHoldMinutes: 14,
        policyBaseHoldMinutes: 149,
      }),
    ).toBe('LATE_SESSION')
    expect(
      resolveXenonV60SessionWindow({
        tag: 'F1_DIR_SEMI',
        signalMinute: 1,
        effectiveHoldMinutes: 119,
        policyBaseHoldMinutes: 119,
      }),
    ).toBe('MARKET_OPEN')
    expect(
      resolveXenonV60SessionWindow({
        tag: 'F3_W1B_ETF',
        signalMinute: 29,
        effectiveHoldMinutes: 90,
        policyBaseHoldMinutes: 90,
      }),
    ).toBe('MORNING_SETTLE')

    // V60 honest mode overrides legacy wideRecovered=true on still-wide quotes.
    const honest = Result.getOrThrow(
      buildXenonCandidateState(
        makeXenonFeatureInputs({
          symbol: 'META',
          tag: 'P2_MID_MEGA',
          side: 'SHORT',
          spreadBps: 11.77,
          wideRecovered: true,
          spreadAdmissionMode: 'TRADE_ANCHORED_ACTIVE_TAPE_BYPASS',
          effectiveHoldMinutes: 103,
          policyBaseHoldMinutes: 149,
        }),
        `bayn_chart_image_${sampleXenonChart.pngHash}`,
        { openingMomentumPairLabel: true, v60HonestState: true, signalMinute: 226 },
      ),
    )
    expect(honest.candidate.spreadCondition).toBe('WIDE')
    expect(honest.candidate.sessionWindow).toBe('AFTERNOON_SESSION')
    expect(honest.candidate.holdingHorizon).toBe('MODERATE_HOLD')
  })

  test('reports honest V60 execution spread caps for observed P2, opening mega-cap, and sparse excluded symbols', () => {
    const msftP2 = Result.getOrThrow(
      buildV60EntryExecutionContext({
        feeAt: '2026-12-30T18:16:00.000Z',
        protocol: candidateJevProtocolV60OrderFlowDocument,
        symbol: 'MSFT',
        side: 'SHORT',
        tag: 'P2_MID_MEGA',
        stopBps: 150,
        observedRanking: true,
        spreadAdmissionMode: 'TRADE_ANCHORED_ACTIVE_TAPE_BYPASS',
        effectiveHoldingMinutes: 103,
        policyBaseHoldingMinutes: 149,
      }),
    )
    expect(msftP2.baselineFlatSpreadCapBps).toBe(5)
    expect(msftP2.tradeAnchoredSpreadBypassEligible).toBe(true)
    expect(msftP2.tradeAnchoredMaxDisplayedIexSpreadBps).toBe(250)
    expect(msftP2.observedRankingMaxSpreadBps).toBe(25)
    expect(msftP2.effectiveMaximumEntrySpreadBps).toBe(25)
    expect(msftP2.extendedHours).toBe(false)
    expect(msftP2.shortLiquidityGateMode).toBe('MEGA_CAP_TRADE_TAPE_PARTICIPATION')

    const msftLong = Result.getOrThrow(
      buildV60EntryExecutionContext({
        feeAt: '2026-12-30T18:16:00.000Z',
        protocol: candidateJevProtocolV60OrderFlowDocument,
        symbol: 'MSFT',
        side: 'LONG',
        tag: 'F1_MEGA_HEDGE',
        stopBps: 150,
        observedRanking: false,
        spreadAdmissionMode: 'TRADE_ANCHORED_ACTIVE_TAPE_BYPASS',
        effectiveHoldingMinutes: 119,
        policyBaseHoldingMinutes: 119,
      }),
    )
    expect(msftLong.observedRankingMaxSpreadBps).toBeNull()
    expect(msftLong.effectiveMaximumEntrySpreadBps).toBe(250)
    expect(msftLong.shortLiquidityGateMode).toBe('NOT_APPLICABLE')

    const cohrShort = Result.getOrThrow(
      buildV60EntryExecutionContext({
        feeAt: '2026-12-30T18:16:00.000Z',
        protocol: candidateJevProtocolV60OrderFlowDocument,
        symbol: 'COHR',
        side: 'SHORT',
        tag: 'F3_W1A_S',
        stopBps: 300,
        observedRanking: false,
        spreadAdmissionMode: 'TIGHT_NATIVE',
        effectiveHoldingMinutes: 119,
        policyBaseHoldingMinutes: 119,
      }),
    )
    expect(cohrShort.tradeAnchoredSpreadBypassEligible).toBe(false)
    expect(cohrShort.effectiveMaximumEntrySpreadBps).toBe(5)
    expect(cohrShort.shortLiquidityGateMode).toBe('LEGACY_IEX_BID_DEPTH_90PCT')
  })

  test('runs end-to-end V60 SHORT wide-quote and LONG tight-quote requests through model decoding and rejects tampering', () => {
    // 1) SHORT P2 at m=225 (104m truncated afternoon hold) with still-wide META (11.77bp) and MSFT (8.05bp) quotes
    const shortFixture = makeObservedEntryFixture({
      minute: 225,
      retFor: (symbol) =>
        symbol === 'META' ? -95 : symbol === 'AMD' ? -85 : symbol === 'MSFT' ? -90 : symbol === 'QQQ' ? -35 : -15,
      transformQuote: (quote, close) => {
        if (quote.symbol === 'META') {
          const half = close * (11.77 / 20_000)
          return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: 600, askSize: 600 }
        }
        if (quote.symbol === 'MSFT') {
          const half = close * (8.05 / 20_000)
          return { ...quote, bidPrice: close - half, askPrice: close + half, bidSize: 600, askSize: 600 }
        }
        return { ...quote, bidPrice: close - 0.01, askPrice: close + 0.01, bidSize: 600, askSize: 600 }
      },
    })
    const shortExpiresAt = new Date(
      Date.parse(shortFixture.observedAt) + candidateJevProtocolV60Document.inferenceValidityMs,
    ).toISOString()
    const shortBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(shortFixture.owned, shortExpiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    const shortRequested = shortBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(shortRequested.length).toBeGreaterThan(0)
    const shortContexts = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(shortFixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    const shortCandidate = shortRequested.find((c) => c.symbol === 'META' || c.symbol === 'MSFT') ?? shortRequested[0]!
    const shortCtx = shortContexts.find((ctx) => ctx.order.symbol === shortCandidate.symbol)!
    const claimedShort = Result.getOrThrow(
      prepareClaimedEntry({
        requestId: shortCandidate.request.requestId,
        input: shortCandidate.request.request,
        observedAt: shortFixture.observedAt,
        expiresAt: shortExpiresAt,
        claimedAt: shortFixture.observedAt,
      }),
    )
    const shortWire = claimedShort.xenonPrepared!
    expect(lintV59XenonJevRequest(shortWire.jevRequest)).toEqual([])
    const shortPrepared = Result.getOrThrow(prepareJevRequest(shortWire.jevRequest))
    const shortResp = makeV59Response(shortWire.jevRequest)
    expect(Result.isSuccess(decodeV59JevResponse(shortWire.jevRequest, shortResp))).toBe(true)
    const shortFilter = evaluateV59XenonJevFilter({
      protocol: candidateJevProtocolV60Document,
      request: shortWire.jevRequest,
      rawResponse: shortResp,
      symbol: shortCandidate.symbol,
      tag: shortCtx.order.tag,
      side: shortCtx.order.side,
    })
    expect(shortFilter.admitted).toBe(true)
    expect(shortPrepared.requestHash).toBe(shortWire.jevRequestHash)

    if (shortCandidate.symbol === 'META' || shortCandidate.symbol === 'MSFT') {
      expect(shortWire.context.featureInputs.wideRecovered).toBe(false)
      expect(shortWire.context.featureInputs.spreadAdmissionMode).toBe('TRADE_ANCHORED_ACTIVE_TAPE_BYPASS')
      expect(shortWire.jevRequest.state.candidate.spreadCondition).toBe('WIDE')
    }
    expect(shortWire.jevRequest.state.candidate.sessionWindow).toBe('AFTERNOON_SESSION')
    expect(shortWire.jevRequest.state.candidate.holdingHorizon).toBe('MODERATE_HOLD')

    const shortEcon = record(shortCandidate.request.request.numericalState['entryEconomics'])
    expect(shortEcon['schemaVersion']).toBe('bayn.v60-entry-economics.v1')
    expect(shortEcon['side']).toBe('SHORT')
    expect(shortEcon['quantityBasis']).toBe('PREALLOCATION_ESTIMATE_NOT_FINAL_ALLOCATION')
    expect(shortEcon['preallocationPlannedNotionalMicros']).toBe(shortCtx.order.notionalMicros.toString())
    expect(shortEcon['maximumHoldingMinutes']).toBe(104)
    expect(shortEcon['policyBaseHoldingMinutes']).toBe(149)
    expect(shortEcon['horizonTruncated']).toBe(true)
    expect(Object.hasOwn(shortEcon, 'holdingExitRequiredBidRiseBps')).toBe(false)
    expect(Object.hasOwn(shortEcon, 'assumedEntryQuantity')).toBe(false)

    const shortExec = record(shortCandidate.request.request.numericalState['execution'])
    expect(shortExec['schemaVersion']).toBe('bayn.v60-entry-execution.v1')
    expect(shortExec['effectiveMaximumEntrySpreadBps']).toBe(25)
    expect(shortExec['baselineFlatSpreadCapBps']).toBe(5)
    expect(shortExec['extendedHours']).toBe(false)
    expect(shortExec['shortLiquidityGateMode']).toBe('MEGA_CAP_TRADE_TAPE_PARTICIPATION')

    // Observability pairing prefers actual Jev state sessionWindow instead of static MIDDAY_SESSION.
    const attribution = extractV59CandidateAttribution(
      shortCandidate.request as unknown as Record<string, unknown>,
      shortWire.jevRequest as unknown as Record<string, unknown>,
    )
    expect(attribution.sessionWindow).toBe('AFTERNOON_SESSION')
    expect(attribution.wideRecovered).toBe(false)

    // Reproducibility check through batch replay.
    const replayed = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(shortFixture.owned.payload, shortBatch.plan, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(replayed.plan.batchId).toBe(shortBatch.plan.batchId)

    // Fail-closed tamper checks.
    const tamperSide = structuredClone(shortCandidate.request.request)
    record(tamperSide.numericalState['entryEconomics'])['side'] = 'LONG'
    expectRejectedEverywhere(tamperSide, 'tampered entryEconomics.side')

    const tamperAskDrop = structuredClone(shortCandidate.request.request)
    record(tamperAskDrop.numericalState['entryEconomics'])['holdingExitRequiredAskDropBps'] = 0.001
    expectRejectedEverywhere(tamperAskDrop, 'tampered holdingExitRequiredAskDropBps')

    const tamperShares = structuredClone(shortCandidate.request.request)
    record(tamperShares.numericalState['entryEconomics'])['preallocationEstimatedShares'] = 9999
    expectRejectedEverywhere(tamperShares, 'tampered preallocationEstimatedShares')

    const tamperSpreadCap = structuredClone(shortCandidate.request.request)
    record(tamperSpreadCap.numericalState['execution'])['effectiveMaximumEntrySpreadBps'] = 5
    expectRejectedEverywhere(tamperSpreadCap, 'tampered effectiveMaximumEntrySpreadBps')

    const tamperExtendedHours = structuredClone(shortCandidate.request.request)
    record(tamperExtendedHours.numericalState['execution'])['extendedHours'] = true
    expectRejectedEverywhere(tamperExtendedHours, 'tampered extendedHours')

    const tamperWideRecovered = structuredClone(shortCandidate.request.request)
    record(record(tamperWideRecovered.numericalState['xenonCandidate'])['featureInputs'])['wideRecovered'] = true
    expectRejectedEverywhere(tamperWideRecovered, 'tampered wideRecovered=true')

    const tamperSpreadMode = structuredClone(shortCandidate.request.request)
    record(record(tamperSpreadMode.numericalState['xenonCandidate'])['featureInputs'])['spreadAdmissionMode'] =
      'TIGHT_NATIVE'
    expectRejectedEverywhere(tamperSpreadMode, 'tampered spreadAdmissionMode')

    const tamperHold = structuredClone(shortCandidate.request.request)
    record(record(tamperHold.numericalState['xenonCandidate'])['featureInputs'])['effectiveHoldMinutes'] = 149
    expectRejectedEverywhere(tamperHold, 'tampered effectiveHoldMinutes')

    const tamperPartialHybrid = structuredClone(shortCandidate.request.request)
    delete record(record(tamperPartialHybrid.numericalState['xenonCandidate'])['featureInputs'])[
      'policyBaseHoldMinutes'
    ]
    expectRejectedEverywhere(tamperPartialHybrid, 'partial hybrid missing policyBaseHoldMinutes')

    // 2) Half-day P2 m=165 (35m hold) -> LATE_SESSION + VERY_SHORT_HOLD
    const halfDay = makeObservedEntryFixture({ minute: 165, calendar: calendarWithMinutes(210) })
    const halfBuilt = buildObservedCandidateRequest(halfDay.owned.verified, OBSERVED_ON_FLAGS)
    expect(halfBuilt.built.jevRequest.state.candidate.sessionWindow).toBe('LATE_SESSION')
    expect(halfBuilt.built.jevRequest.state.candidate.holdingHorizon).toBe('VERY_SHORT_HOLD')
    expect(record(halfBuilt.entryInput.input.numericalState['entryEconomics'])['maximumHoldingMinutes']).toBe(35)
    expect(record(halfBuilt.entryInput.input.numericalState['entryEconomics'])['horizonTruncated']).toBe(true)

    // 3) LONG full-hold P2 m=150 (149m) -> MIDDAY_SESSION + EXTENDED_HOLD
    const longMidday = makeObservedEntryFixture({ minute: 150 })
    const longBuilt = buildObservedCandidateRequest(longMidday.owned.verified, OBSERVED_ON_FLAGS)
    expect(longBuilt.built.jevRequest.state.candidate.direction).toBe('LONG')
    expect(longBuilt.built.jevRequest.state.candidate.sessionWindow).toBe('MIDDAY_SESSION')
    expect(longBuilt.built.jevRequest.state.candidate.holdingHorizon).toBe('EXTENDED_HOLD')
    expect(longBuilt.built.jevRequest.state.candidate.spreadCondition).toBe('NORMAL')
    expect(record(longBuilt.entryInput.input.numericalState['entryEconomics'])['side']).toBe('LONG')
    expect(record(longBuilt.entryInput.input.numericalState['entryEconomics'])['horizonTruncated']).toBe(false)
    expect(lintV59XenonJevRequest(longBuilt.built.jevRequest)).toEqual([])
  })

  test('preserves retained V59 and pre-migration V60 signed historical evidence compatibility', () => {
    // V59 keeps legacy entryEconomics and WIDE_RECOVERED untouched.
    const v59Fixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV59Document,
    })
    const v59Ctx = Result.getOrThrow(xenonEntryOrdersWithFeatures(v59Fixture.owned.verified, { graceMinutes: 2 }))[0]!
    const v59Input = Result.getOrThrow(xenonV59RequestFromObservation(v59Fixture.owned.verified, v59Ctx))
    const v59Econ = record(v59Input.input.numericalState['entryEconomics'])
    expect(v59Econ['schemaVersion']).toBeUndefined()
    expect(Object.hasOwn(v59Econ, 'assumedEntryQuantity')).toBe(true)
    const v59Built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(v59Input.input))
    expect(v59Built.jevRequest.state.candidate.holdingHorizon).toBeUndefined()
    expect(v59Built.jevRequest.state.candidate.sessionWindow).toBe('MIDDAY_SESSION')

    // Simulated pre-migration V60 input (legacy entryEconomics, no new markers) still builds & verifies handoff.
    const v60Fixture = makeObservedEntryFixture({ minute: 225 })
    const v60Ctx = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(v60Fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )[0]!
    const modernInput = Result.getOrThrow(xenonV59RequestFromObservation(v60Fixture.owned.verified, v60Ctx))
    const legacyV60 = structuredClone(modernInput.input)
    const legacyEcon = Result.getOrThrow(
      jevEntryEconomics({
        feeAt: v60Fixture.observedAt,
        protocol: legacyV60.protocol,
        symbol: legacyV60.chartSource.symbol,
        bidMicros: BigInt(legacyV60.funding.bidMicros),
        askMicros: BigInt(legacyV60.funding.askMicros),
        capitalMicros: legacyV60.funding.capitalMicros,
        cryptoFeeTier: null,
      }),
    )
    if (legacyEcon === null) throw new Error('Expected legacy economics')
    const legacyState = legacyV60.numericalState as Record<string, Schema.Json>
    legacyState['entryEconomics'] = {
      ...legacyEcon,
      maximumHoldingMinutes: v60Ctx.order.maxHoldMinutes,
    } as unknown as Schema.Json
    const legacyFi = record(record(legacyV60.numericalState['xenonCandidate'])['featureInputs'])
    delete legacyFi['spreadAdmissionMode']
    delete legacyFi['effectiveHoldMinutes']
    delete legacyFi['policyBaseHoldMinutes']
    legacyState['execution'] = {
      orderType: 'LIMIT',
      timeInForce: 'DAY',
      extendedHours: false,
      sizingPolicy: legacyV60.protocol.entrySizingPolicy,
      maximumEntrySpreadBps: 5,
      maximumEntryFeeBps: 0,
      maximumExitFeeBps: 0,
      estimatedRoundTripFeesBps: 0,
    }
    const preparedLegacy = Result.getOrThrow(prepareEntryInferenceInput(legacyV60))
    const builtLegacy = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(preparedLegacy.input))
    expect(builtLegacy.jevRequest.state.candidate.sessionWindow).toBe('MIDDAY_SESSION')
    expect(builtLegacy.jevRequest.state.candidate.holdingHorizon).toBeUndefined()
    const expiresAt = new Date(Date.parse(v60Fixture.observedAt) + legacyV60.protocol.inferenceValidityMs).toISOString()
    const handoffMaterial = {
      schemaVersion: 'bayn.entry-handoff.v6' as const,
      requestId: 'b'.repeat(64),
      inputHash: preparedLegacy.requestHash,
      visualRequestHash: builtLegacy.chartHash,
      recordedAt: v60Fixture.observedAt,
      disposition: {
        status: 'READY' as const,
        jevRequest: builtLegacy.jevRequest,
        jevRequestHash: builtLegacy.jevRequestHash,
      },
    }
    const handoff = {
      ...handoffMaterial,
      handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)),
    }
    expect(
      Result.isSuccess(
        decodeEntryHandoff(
          { requestId: 'b'.repeat(64), input: preparedLegacy.input, observedAt: v60Fixture.observedAt, expiresAt },
          handoff,
        ),
      ),
    ).toBe(true)

    // Non-V60 rejects new V60 semantic marker fields.
    const pollutedV59 = structuredClone(v59Input.input)
    record(record(pollutedV59.numericalState['xenonCandidate'])['featureInputs'])['spreadAdmissionMode'] =
      'TIGHT_NATIVE'
    expect(Result.isFailure(buildV59XenonJevRequestFromEntryInput(pollutedV59))).toBe(true)

    // Suppress unused helper lint warning if any.
    expect(typeof makeJevBatchPlan).toBe('function')
  })
})
