import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { defaultBaynFeatureFlags } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import {
  makeJevBatchPlan,
  makeJevBatchResult,
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
} from './batch'
import { prepareJevRequest } from './contract'
import { decideJevEntry } from './decision'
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
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { jevMarketForSymbol } from './markets'
import { JevObservationSchema } from './observation-contract'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV60OrderFlowIdentity,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  v60OrderFlowEquityPolicyHash,
} from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { reproduceJevStudyBatchEvidence } from './study-evidence'
import { verifyJevStudyExportRow } from './study-export'
import {
  prepareJevTradingSignalBatch,
  reproduceDecodedJevTradingSignalBatchEvidence,
  reproduceJevRequestFromObservation,
  reproduceJevTradingSignalBatch,
  reproduceJevTradingSignalBatchEvidence,
  reproducePreparedJevTradingSignalBatchEvidence,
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
import { classifyV60EntrySemantics } from './v60-xenon-evidence'
import {
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  makeXenonFeatureInputs,
  sampleXenonChart,
  xenonTestSession,
} from './xenon-observed.test-support'
import { OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS } from './xenon-risk.test-support'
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
    const legacyMarket = jevMarketForSymbol(legacyV60.chartSource.symbol)
    const legacyBid = BigInt(legacyV60.funding.bidMicros)
    const legacyAsk = BigInt(legacyV60.funding.askMicros)
    legacyFi['wideRecovered'] =
      (legacyAsk - legacyBid) * 20_000n > BigInt(legacyMarket.maximumEntrySpreadBps) * (legacyAsk + legacyBid)
    const legacyEntryFee = legacyEcon.entryTakerFeeBps ?? legacyMarket.estimatedTakerFeeBps
    const legacyExitFee = legacyMarket.estimatedTakerFeeBps
    legacyState['execution'] = {
      orderType: 'LIMIT',
      timeInForce: 'DAY',
      extendedHours: true,
      sizingPolicy: legacyV60.protocol.entrySizingPolicy,
      maximumEntrySpreadBps: legacyMarket.maximumEntrySpreadBps,
      maximumEntryFeeBps: legacyEntryFee,
      maximumExitFeeBps: legacyExitFee,
      estimatedRoundTripFeesBps: legacyEntryFee + legacyExitFee,
    }
    const preparedLegacy = Result.getOrThrow(prepareEntryInferenceInput(legacyV60))
    expect(classifyV60EntrySemantics(preparedLegacy.input)).toBe('retained_pre_economics')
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

    // Live inference claim rejects retained pre-migration V60 inputs.
    expect(
      Result.isFailure(
        prepareClaimedEntry({
          requestId: 'b'.repeat(64),
          input: preparedLegacy.input,
          observedAt: v60Fixture.observedAt,
          expiresAt,
          claimedAt: v60Fixture.observedAt,
        }),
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

  test('replays pre-migration V60 batches, requests, study export, and non-observed data-envelope calendars while failing closed on tamper and downgrade', () => {
    const buildRetainedRequestFromActive = (
      activeReq: Extract<
        Result.Result.Success<ReturnType<typeof prepareJevTradingSignalBatch>>['plan']['candidates'][number],
        { status: JevCandidatePlanStatus.Requested }
      >['request'],
      observedAt: string,
    ) => {
      const legacyInput = structuredClone(activeReq.request)
      const legacyMarket = jevMarketForSymbol(legacyInput.chartSource.symbol)
      const bidMicros = BigInt(legacyInput.funding.bidMicros)
      const askMicros = BigInt(legacyInput.funding.askMicros)
      const legacyEcon = Result.getOrThrow(
        jevEntryEconomics({
          feeAt: observedAt,
          cryptoFeeTier: legacyInput.funding.cryptoFeeTier,
          protocol: legacyInput.protocol,
          symbol: legacyInput.chartSource.symbol,
          bidMicros,
          askMicros,
          capitalMicros: legacyInput.funding.capitalMicros,
        }),
      )
      if (legacyEcon === null) throw new Error('Expected legacy economics')
      const state = legacyInput.numericalState as Record<string, Schema.Json>
      const task = record(state['task'])
      const holdMinutes = Number(task['horizonMinutes'])
      state['entryEconomics'] = {
        ...legacyEcon,
        maximumHoldingMinutes: holdMinutes,
      } as unknown as Schema.Json
      const entryFeeBps = legacyEcon.entryTakerFeeBps ?? legacyMarket.estimatedTakerFeeBps
      const exitFeeBps = legacyMarket.estimatedTakerFeeBps
      state['execution'] = {
        orderType: 'LIMIT',
        timeInForce: 'DAY',
        extendedHours: true,
        sizingPolicy: legacyInput.protocol.entrySizingPolicy,
        maximumEntrySpreadBps: legacyMarket.maximumEntrySpreadBps,
        maximumEntryFeeBps: entryFeeBps,
        maximumExitFeeBps: exitFeeBps,
        estimatedRoundTripFeesBps: entryFeeBps + exitFeeBps,
      }
      const fi = record(record(state['xenonCandidate'])['featureInputs'])
      delete fi['spreadAdmissionMode']
      delete fi['effectiveHoldMinutes']
      delete fi['policyBaseHoldMinutes']
      fi['wideRecovered'] =
        (askMicros - bidMicros) * 20_000n > BigInt(legacyMarket.maximumEntrySpreadBps) * (askMicros + bidMicros)

      const prepared = Result.getOrThrow(prepareEntryInferenceInput(legacyInput))
      const { requestId: _id, ...material } = activeReq
      const updatedMaterial = { ...material, requestHash: prepared.requestHash, request: prepared.input }
      return {
        ...updatedMaterial,
        requestId: Result.getOrThrow(canonicalHashV1Result(updatedMaterial)),
      }
    }

    const bothFlags = { ...OBSERVED_ON_FLAGS, xenonTripleRisk: true }
    const fixture = makeObservedEntryFixture({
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
    const expiresAt = new Date(
      Date.parse(fixture.observedAt) + candidateJevProtocolV60Document.inferenceValidityMs,
    ).toISOString()
    const activeBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: bothFlags,
      }),
    )
    const activeRequested = activeBatch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(activeRequested.length).toBeGreaterThanOrEqual(2)

    const retainedCandidates = activeBatch.plan.candidates.map((candidate) =>
      candidate.status === JevCandidatePlanStatus.Requested
        ? { ...candidate, request: buildRetainedRequestFromActive(candidate.request, fixture.observedAt) }
        : candidate,
    )
    const { batchId: _activeBatchId, ...planMaterial } = activeBatch.plan
    const retainedPlan = Result.getOrThrow(
      makeJevBatchPlan({
        ...planMaterial,
        candidates: retainedCandidates,
      }),
    )
    expect(retainedPlan.batchId).not.toBe(activeBatch.plan.batchId)

    const serializedObs = JSON.parse(JSON.stringify(fixture.owned.payload)) as unknown
    const serializedRetainedPlan = JSON.parse(JSON.stringify(retainedPlan)) as typeof retainedPlan
    const sessionDate = fixture.owned.verified.snapshot.manifest.sessionDate
    const accountId = fixture.owned.verified.portfolio.brokerState.account.accountId

    // 1) Replay works for both requested candidates and full batch with both flags.
    for (const candidate of serializedRetainedPlan.candidates) {
      if (candidate.status !== JevCandidatePlanStatus.Requested) continue
      expect(classifyV60EntrySemantics(candidate.request.request)).toBe('retained_pre_economics')
      expect(
        Result.getOrThrow(
          reproduceJevRequestFromObservation(candidate.request, serializedObs, { featureFlags: bothFlags }),
        ).requestHash,
      ).toBe(candidate.request.requestHash)
    }
    const replayedEvidence = Result.getOrThrow(
      reproduceJevTradingSignalBatchEvidence(serializedObs, serializedRetainedPlan, { featureFlags: bothFlags }),
    )
    expect(replayedEvidence.plan.batchId).toBe(retainedPlan.batchId)
    expect(
      Result.getOrThrow(
        reproduceJevTradingSignalBatch(serializedObs, serializedRetainedPlan, { featureFlags: bothFlags }),
      ).batchId,
    ).toBe(retainedPlan.batchId)
    const decodedObs = Result.getOrThrow(Schema.decodeUnknownResult(JevObservationSchema)(serializedObs))
    expect(
      Result.getOrThrow(
        reproduceDecodedJevTradingSignalBatchEvidence(decodedObs, replayedEvidence.plan, {
          featureFlags: bothFlags,
        }),
      ).plan.batchId,
    ).toBe(retainedPlan.batchId)

    // Build signed result for decideJevEntry and study export.
    const startedMs = Date.parse(fixture.observedAt)
    const decidedAt = new Date(startedMs + 200).toISOString()
    const resultCandidates = retainedPlan.candidates.map((candidate) => {
      if (candidate.status === JevCandidatePlanStatus.Excluded) {
        return { status: JevCandidateResultStatus.Excluded as const, symbol: candidate.symbol }
      }
      const req = candidate.request
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.request))
      const resp = makeV59Response(built.jevRequest)
      const handoffMaterial = {
        schemaVersion: 'bayn.entry-handoff.v6' as const,
        requestId: req.requestId,
        inputHash: req.requestHash,
        visualRequestHash: built.chartHash,
        recordedAt: new Date(startedMs + 20).toISOString(),
        disposition: {
          status: 'READY' as const,
          jevRequest: built.jevRequest,
          jevRequestHash: built.jevRequestHash,
        },
      }
      const handoff = {
        ...handoffMaterial,
        handoffHash: Result.getOrThrow(canonicalHashV1Result(handoffMaterial)),
      }
      const receipt = Result.getOrThrow(
        makeJevEvaluationReceipt(req, {
          schemaVersion: 'bayn.jev-evaluation-receipt.v3',
          requestId: req.requestId,
          startedAt: new Date(startedMs + 10).toISOString(),
          completedAt: new Date(startedMs + 150).toISOString(),
          outcome: {
            status: JevOutcome.Completed,
            completion: {
              handoff,
              completedAt: new Date(startedMs + 140).toISOString(),
              jev: {
                status: 'RECEIVED' as const,
                inference: {
                  requestHash: built.jevRequestHash,
                  responseHash: Result.getOrThrow(canonicalHashV1Result(resp)),
                  startedAt: new Date(startedMs + 30).toISOString(),
                  completedAt: new Date(startedMs + 130).toISOString(),
                  response: resp,
                },
              },
            },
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
      return {
        status: JevCandidateResultStatus.Resolved as const,
        symbol: candidate.symbol,
        requestId: req.requestId,
        receipt,
        resolution,
      }
    })
    const retainedBatchResult = Result.getOrThrow(
      makeJevBatchResult(retainedPlan, {
        schemaVersion: 'bayn.jev-batch-result.v1',
        batchId: retainedPlan.batchId,
        completedAt: decidedAt,
        candidates: resultCandidates,
      }),
    )
    const decided = Result.getOrThrow(
      decideJevEntry(
        {
          observation: serializedObs,
          batchPlan: serializedRetainedPlan,
          batchResult: JSON.parse(JSON.stringify(retainedBatchResult)),
          decidedAt,
        },
        { featureFlags: bothFlags },
      ),
    )
    expect(decided.schemaVersion).toBe('bayn.jev-entry-target.v7')

    // 2) Non-observed V60 with defaultBaynFeatureFlags & wider 08:00-17:00 ET data-envelope calendar (540m data vs 390m regular).
    const dataEnvelopeCalendar = Result.getOrThrow(
      normalizeMarketCalendarResult(
        [
          {
            date: xenonTestSession.sessionDate,
            session_open: '0400',
            session_close: '2000',
            open: '09:30',
            close: '16:00',
          },
        ],
        { start: xenonTestSession.sessionDate, end: xenonTestSession.sessionDate },
      ),
    )
    const nonObservedFixture = makeObservedEntryFixture({
      minute: 225,
      calendar: dataEnvelopeCalendar,
    })
    const nonObsExpiresAt = new Date(
      Date.parse(nonObservedFixture.observedAt) + candidateJevProtocolV60Document.inferenceValidityMs,
    ).toISOString()
    const nonObsActiveBatch = Result.getOrThrow(
      prepareJevTradingSignalBatch(nonObservedFixture.owned, nonObsExpiresAt, JevBatchPlanVersion.V8, {
        featureFlags: defaultBaynFeatureFlags,
      }),
    )
    const nonObsActiveRequested = nonObsActiveBatch.plan.candidates.filter(
      (c) => c.status === JevCandidatePlanStatus.Requested,
    )
    expect(nonObsActiveRequested.length).toBeGreaterThan(0)
    const nonObsFirst = nonObsActiveRequested[0]!
    expect(record(nonObsFirst.request.request.numericalState['session'])['minutesSinceOpen']).toBeGreaterThan(300)
    expect(record(nonObsFirst.request.request.numericalState['task'])['horizonMinutes']).toBe(104)
    expect(
      Result.getOrThrow(
        reproduceJevTradingSignalBatchEvidence(
          JSON.parse(JSON.stringify(nonObservedFixture.owned.payload)),
          JSON.parse(JSON.stringify(nonObsActiveBatch.plan)),
        ),
      ).plan.batchId,
    ).toBe(nonObsActiveBatch.plan.batchId)

    const nonObsRetainedCandidates = nonObsActiveBatch.plan.candidates.map((candidate) =>
      candidate.status === JevCandidatePlanStatus.Requested
        ? { ...candidate, request: buildRetainedRequestFromActive(candidate.request, nonObservedFixture.observedAt) }
        : candidate,
    )
    const { batchId: _nonObsBatchId, ...nonObsMaterial } = nonObsActiveBatch.plan
    const nonObsRetainedPlan = Result.getOrThrow(
      makeJevBatchPlan({
        ...nonObsMaterial,
        candidates: nonObsRetainedCandidates,
      }),
    )
    const nonObsSerialized = JSON.parse(JSON.stringify(nonObservedFixture.owned.payload)) as unknown
    const nonObsRetainedSerialized = JSON.parse(JSON.stringify(nonObsRetainedPlan)) as typeof nonObsRetainedPlan
    expect(
      Result.getOrThrow(reproduceJevStudyBatchEvidence(nonObsSerialized, nonObsRetainedSerialized)).plan.batchId,
    ).toBe(nonObsRetainedPlan.batchId)
    const nonObsAccountId = nonObservedFixture.owned.verified.portfolio.brokerState.account.accountId
    const nonObsRow = {
      batchId: nonObsRetainedPlan.batchId,
      cycleId: nonObsRetainedPlan.cycleId,
      observationHash: nonObsRetainedPlan.observationHash,
      observation: nonObsSerialized,
      plan: nonObsRetainedSerialized,
      result: null,
    }
    expect(
      Result.getOrThrow(verifyJevStudyExportRow(nonObsRow, xenonTestSession.sessionDate, nonObsAccountId)).batchId,
    ).toBe(nonObsRetainedPlan.batchId)

    // 3) Mixed batch (1 active + 1 retained candidate, rehashed) MUST fail closed.
    let flippedOne = false
    const mixedCandidates = activeBatch.plan.candidates.map((candidate) => {
      if (!flippedOne && candidate.status === JevCandidatePlanStatus.Requested) {
        flippedOne = true
        return { ...candidate, request: buildRetainedRequestFromActive(candidate.request, fixture.observedAt) }
      }
      return candidate
    })
    const mixedPlan = Result.getOrThrow(makeJevBatchPlan({ ...planMaterial, candidates: mixedCandidates }))
    expect(
      Result.isFailure(reproduceJevTradingSignalBatchEvidence(serializedObs, mixedPlan, { featureFlags: bothFlags })),
    ).toBe(true)

    // 4) Tampered legacy economics, execution, and wideRecovered MUST fail closed everywhere.
    const firstRetained = retainedPlan.candidates.find((c) => c.status === JevCandidatePlanStatus.Requested)!
    const tamperLegacy = (label: string, mutate: (input: EntryInferenceInput) => void) => {
      const copy = structuredClone(firstRetained.request.request)
      mutate(copy)
      expectRejectedEverywhere(copy, label)
      const { requestId: _id, ...rm } = firstRetained.request
      const tamperedHash = Result.getOrThrow(canonicalHashV1Result(copy))
      const resealedReq = {
        ...rm,
        requestHash: tamperedHash,
        request: copy,
      }
      const forgedReq = { ...resealedReq, requestId: Result.getOrThrow(canonicalHashV1Result(resealedReq)) }
      expect(
        Result.isFailure(reproduceJevRequestFromObservation(forgedReq, serializedObs, { featureFlags: bothFlags })),
        `reproduceReq: ${label}`,
      ).toBe(true)
      const forgedCandidates = retainedPlan.candidates.map((c) =>
        c.symbol === firstRetained.symbol && c.status === JevCandidatePlanStatus.Requested
          ? { ...c, request: forgedReq }
          : c,
      )
      expect(
        Result.isFailure(makeJevBatchPlan({ ...planMaterial, candidates: forgedCandidates })),
        `makeJevBatchPlan: ${label}`,
      ).toBe(true)
      const forgedBatchMaterial = { ...planMaterial, candidates: forgedCandidates }
      const forgedBatch = {
        ...forgedBatchMaterial,
        batchId: Result.getOrThrow(canonicalHashV1Result(forgedBatchMaterial)),
      }
      expect(
        Result.isFailure(
          reproduceJevTradingSignalBatchEvidence(serializedObs, forgedBatch, { featureFlags: bothFlags }),
        ),
        `reproduceBatch: ${label}`,
      ).toBe(true)
      expect(
        Result.isFailure(
          verifyJevStudyExportRow(
            {
              batchId: forgedBatch.batchId,
              cycleId: forgedBatch.cycleId,
              observationHash: forgedBatch.observationHash,
              observation: serializedObs,
              plan: forgedBatch,
              result: null,
            },
            sessionDate,
            accountId,
          ),
        ),
        `studyExport: ${label}`,
      ).toBe(true)
    }

    tamperLegacy('legacy holdingExitRequiredBidRiseBps', (input) => {
      record(input.numericalState['entryEconomics'])['holdingExitRequiredBidRiseBps'] = 999
    })
    tamperLegacy('legacy maximumHoldingMinutes', (input) => {
      record(input.numericalState['entryEconomics'])['maximumHoldingMinutes'] = 149
    })
    tamperLegacy('legacy execution extendedHours=false', (input) => {
      record(input.numericalState['execution'])['extendedHours'] = false
    })
    tamperLegacy('legacy execution spread cap', (input) => {
      record(input.numericalState['execution'])['maximumEntrySpreadBps'] = 25
    })
    tamperLegacy('legacy wideRecovered flipped', (input) => {
      const fi = record(record(input.numericalState['xenonCandidate'])['featureInputs'])
      fi['wideRecovered'] = !fi['wideRecovered']
    })
    tamperLegacy('legacy unknown schemaVersion', (input) => {
      record(input.numericalState['entryEconomics'])['schemaVersion'] = 'bayn.v60-entry-economics.v99'
    })

    // 5) Tampered active V60 batch MUST fail closed without retrying pre-migration mode.
    const activeFirst = activeRequested[0]!
    const tamperedActiveInput = structuredClone(activeFirst.request.request)
    record(tamperedActiveInput.numericalState['entryEconomics'])['preallocationEstimatedShares'] = 1
    const { requestId: _aid, ...activeRm } = activeFirst.request
    const activeTamperedBase = {
      ...activeRm,
      requestHash: Result.getOrThrow(canonicalHashV1Result(tamperedActiveInput)),
      request: tamperedActiveInput,
    }
    const forgedActiveReq = {
      ...activeTamperedBase,
      requestId: Result.getOrThrow(canonicalHashV1Result(activeTamperedBase)),
    }
    const forgedActiveCandidates = activeBatch.plan.candidates.map((c) =>
      c.symbol === activeFirst.symbol && c.status === JevCandidatePlanStatus.Requested
        ? { ...c, request: forgedActiveReq }
        : c,
    )
    expect(Result.isFailure(makeJevBatchPlan({ ...planMaterial, candidates: forgedActiveCandidates }))).toBe(true)
    const forgedActiveMaterial = { ...planMaterial, candidates: forgedActiveCandidates }
    const forgedActiveBatch = {
      ...forgedActiveMaterial,
      batchId: Result.getOrThrow(canonicalHashV1Result(forgedActiveMaterial)),
    }
    expect(
      Result.isFailure(
        reproduceJevTradingSignalBatchEvidence(serializedObs, forgedActiveBatch, { featureFlags: bothFlags }),
      ),
    ).toBe(true)

    // 6) In-memory PreparedJevBatch retry rejects downgrading to retained pre-migration semantics.
    const downgradedPrepared = Object.create(Object.getPrototypeOf(activeBatch)) as typeof activeBatch
    Object.assign(downgradedPrepared, activeBatch, { plan: retainedPlan })
    expect(
      Result.isFailure(
        reproducePreparedJevTradingSignalBatchEvidence(downgradedPrepared, {
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      ),
    ).toBe(true)

    // Also verify live active PreparedJevBatch rejects a different flag cut that changes batchId.
    expect(
      Result.isFailure(
        reproducePreparedJevTradingSignalBatchEvidence(activeBatch, {
          featureFlags: OBSERVED_OFF_FLAGS,
        }),
      ),
    ).toBe(true)

    // Study export row rejects non-observed active batch mismatched against session date.
    expect(Result.isFailure(verifyJevStudyExportRow(nonObsRow, '2026-01-01', nonObsAccountId))).toBe(true)
  })
})
