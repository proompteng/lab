import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import type { MarketCalendarSession } from '../../broker/alpaca/model'
import {
  defaultXenonIntradayCorePolicy,
  effectiveXenonHoldMinutes,
  isRollingXenonMinute,
  maxRollingXenonMinuteExclusive,
  rollingXenonSchedule,
  xenonFlattenMinute,
  xenonP2ExitMinute,
  xenonWaveBaseHoldMinutes,
} from '../../strategy/xenon-intraday-core/policy'
import { XENON_ORDER_TAGS } from '../../strategy/xenon-intraday-core/signals'
import { JevCandidatePlanStatus } from '../batch'
import { prepareJevRequest } from '../contract'
import {
  buildJevExitAdviceRequest,
  evaluateJevExitAdviceResponse,
  exitAdviceStillApplies,
  isActionableExitAdviceZone,
  prepareJevExitAdviceQuote,
  recheckJevExitAdviceActionableZone,
  type JevExitAdviceFacts,
} from '../exit-advice'
import { prepareClaimedEntry } from '../entry-inference'
import { nativeJevFixture } from '../native.test-support'
import { JevPurpose } from '../portfolio'
import {
  candidateJevProtocolV59Document,
  candidateJevProtocolV60OrderFlowDocument,
  decodeJevProtocol,
} from '../protocol'
import type { IntradayBar, IntradayQuote } from '../../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../../market-data/streaming/snapshot'
import { isShortExitPlan } from '../../strategy/funded-exit-plan'
import { usesRollingXenon } from '../protocol-features'
import { usesXenonVetoes } from '../protocol-schema'
import { reproduceJevTradingSignalBatch, selectionExclusionsForPreparedBatch } from '../trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from '../v59-xenon-candidate-request'
import { makeV59Response } from '../v59-xenon-cutover.test-support'
import { mapXenonTagToSemantics, resolveXenonV60SessionWindow } from '../v59-xenon-features'
import { evaluateV59XenonJevFilter } from '../v59-xenon-filter'
import { resolveV59XenonAdmissionMode } from '../xenon-basket'
import { makeObservedEntryFixture, prepareObservedBatchRequests } from '../xenon-observed.test-support'
import { OBSERVED_ON_FLAGS } from '../xenon-risk.test-support'
import { isV60PaperXenonProtocol } from '../xenon-rolling-flags'
import { originatingXenonDecisionMinute } from '../xenon-signals'
import { captureXenonWire } from '../xenon-wire.test-support'
import { xenonEntryWindow } from '../xenon-window'
import {
  auditSavedJevBatchAttempt,
  compileServingPolicy,
  compileSetupSchedule,
  defaultExitAdviceJevRule,
  defaultExitAdviceManagementRule,
  incumbentXenonServingPolicy,
  openingDirectionalSetup,
  openingPairSetup,
  requireIncumbentLeg,
  requireSetupByTag,
  rollingSetup,
} from './index'

// Independent reference copy of the pre-extraction schedule logic for exact parity verification.
const referenceOriginatingMinute = (
  minute: number,
  graceMinutes: 0 | 2,
  protocol: {
    readonly schemaVersion: string
    readonly equityPolicyHash?: string
    readonly entryMaxMinutesFromOpen?: number
  },
  totalMinutes: number,
): number | null => {
  if (!Number.isInteger(minute) || minute < 0 || minute >= totalMinutes) return null
  const boundV60Session = isV60PaperXenonProtocol(protocol)
  const flattenMin = boundV60Session ? xenonFlattenMinute(totalMinutes) : undefined
  const rollingLimit = boundV60Session
    ? Math.min(maxRollingXenonMinuteExclusive(totalMinutes), xenonP2ExitMinute(totalMinutes))
    : undefined
  if (flattenMin !== undefined && minute >= flattenMin - 1) return null
  if (usesRollingXenon(protocol)) {
    const start = minute - (minute % rollingXenonSchedule.intervalMinutes)
    if (
      isRollingXenonMinute(start, totalMinutes) &&
      minute - start <= graceMinutes &&
      (rollingLimit === undefined || minute < rollingLimit)
    ) {
      return start
    }
  }
  const latestP2EntryExclusive =
    totalMinutes -
    defaultXenonIntradayCorePolicy.hardFlatBeforeCloseMinutes -
    rollingXenonSchedule.minimumMinutesBeforeFlatten
  for (const decisionMinute of [1, 29, defaultXenonIntradayCorePolicy.p2MidEntryMinute] as const) {
    if (flattenMin !== undefined) {
      if (decisionMinute === 1 && 1 >= Math.min(150, flattenMin - 10)) continue
      if (decisionMinute === 29 && flattenMin - 29 < 45) continue
    }
    if (
      decisionMinute === defaultXenonIntradayCorePolicy.p2MidEntryMinute &&
      (rollingLimit !== undefined
        ? decisionMinute >= rollingLimit || minute >= rollingLimit
        : decisionMinute >= latestP2EntryExclusive)
    ) {
      continue
    }
    if (minute >= decisionMinute && minute <= decisionMinute + graceMinutes) return decisionMinute
  }
  return null
}

const makeExitAdviceFacts = (): JevExitAdviceFacts => {
  const at = '2026-09-04T14:47:10.000Z'
  const fillAt = '2026-09-04T14:31:00.000Z'
  const native = nativeJevFixture(JevPurpose.Manage, fillAt, 'account', candidateJevProtocolV60OrderFlowDocument)
  if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const symbol = native.portfolio.entryFills[0]!.symbol
  const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
  const entryPrice =
    Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) / 1_000_000
  const short = isShortExitPlan(exitPlan)
  const closes = Array.from({ length: 16 }, (_, i) =>
    short ? entryPrice * (1 + i * 0.0003) : entryPrice * (1 - i * 0.0003),
  )
  const startMs = Date.parse(fillAt)
  const bars: IntradayBar[] = closes.map((close, idx) => {
    const open = idx === 0 ? close : closes[idx - 1]!
    return {
      provider: 'alpaca',
      universeId: 'test',
      universeSymbolHash: '0'.repeat(64),
      feed: 'iex',
      marketSession: 'regular',
      delayClass: 'real_time_exchange_only',
      symbol,
      eventAt: new Date(startMs + idx * 60_000).toISOString(),
      ingestedAt: new Date(startMs + (idx + 1) * 60_000).toISOString(),
      sourceTopic: 'bars',
      sourcePartition: 0,
      sourceOffset: String(idx + 1),
      schemaVersion: 1,
      channel: 'bars',
      final: true,
      open,
      high: Math.max(open, close) + 0.01,
      low: Math.min(open, close) - 0.01,
      close,
      volume: 1000,
      vwap: close,
      tradeCount: '10',
    }
  })
  const lastClose = closes.at(-1)!
  const quote: IntradayQuote = {
    provider: 'alpaca',
    universeId: 'test',
    universeSymbolHash: '0'.repeat(64),
    feed: 'iex',
    marketSession: 'regular',
    delayClass: 'real_time_exchange_only',
    symbol,
    eventAt: at,
    ingestedAt: at,
    sourceTopic: 'quotes',
    sourcePartition: 0,
    sourceOffset: '1',
    schemaVersion: 1,
    bidPrice: lastClose - 0.01,
    bidSize: 300,
    askPrice: lastClose + 0.01,
    askSize: 300,
  }
  const contextSnapshot = {
    bars,
    quotes: [quote],
    trades: [],
    latestQuotes: { [symbol]: quote },
    manifest: {
      rangeEndAt: '2026-09-04T14:47:00.000Z',
      snapshotId: 'b'.repeat(64),
    },
  } as unknown as StrategyMarketSnapshot
  const protocol = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
  return Result.getOrThrow(
    prepareJevExitAdviceQuote({
      portfolio: native.portfolio,
      exitPlan,
      protocol,
      symbol,
      observedAt: at,
      exitAt: '2026-09-04T17:00:00.000Z',
      quote,
    }),
  ).withMarketContext(contextSnapshot)
}

const makeExitAdviceRawResponse = (
  request: ReturnType<typeof buildJevExitAdviceRequest> extends Result.Result<infer T, unknown>
    ? T extends { readonly request: infer R }
      ? R
      : never
    : never,
  evidenceIdentifiable = 0.9,
) => ({
  model: request.model,
  usage: { input_tokens: 100, output_tokens: 20 },
  answers: {
    evidence_identifiable: { type: 'noul', noul: evidenceIdentifiable },
    trajectory_regime: {
      type: 'choice',
      choice: 'adverse_reversal',
      confidence: 0.85,
      probabilities: {
        favorable_continuation: 0.05,
        orderly_pullback: 0.05,
        stalled_drift: 0.1,
        adverse_reversal: 0.8,
      },
    },
    thesis_intact: { type: 'noul', noul: 0.1 },
    adverse_reversal_confirmed: { type: 'noul', noul: 0.9 },
    continuation_likely: { type: 'noul', noul: 0.1 },
    participation_quality: {
      type: 'score',
      score: 1.0,
      confidence: 0.8,
      probabilities: { '0': 0.3, '1': 0.45, '2': 0.2, '3': 0.05, '4': 0 },
      legend: { '0': 'dead', '1': 'weak', '2': 'normal', '3': 'strong', '4': 'surging' },
    },
    winner_exhaustion: { type: 'noul', noul: 0.8 },
  },
})

describe('incumbent setup extraction parity', () => {
  const v60 = candidateJevProtocolV60OrderFlowDocument
  const v59 = candidateJevProtocolV59Document

  test('schedule matches reference originating minute across every minute of 390m, 351m, 216m, 210m, and 60m sessions', () => {
    for (const protocol of [v60, v59]) {
      for (const grace of [0, 2] as const) {
        for (const totalMinutes of [390, 351, 216, 210, 60]) {
          for (let minute = 0; minute < totalMinutes; minute++) {
            expect(originatingXenonDecisionMinute(minute, grace, protocol, totalMinutes)).toBe(
              referenceOriginatingMinute(minute, grace, protocol, totalMinutes),
            )
          }
        }
      }
    }
  })

  test('concurrent window rule matches incumbent opening, minute-29 rebalance, and rolling semantics', () => {
    const session: MarketCalendarSession = {
      date: '2026-12-31',
      openAt: '2026-12-31T14:30:00.000Z',
      closeAt: '2026-12-31T21:00:00.000Z',
    }
    const at = (minute: number) => new Date(Date.parse(session.openAt) + (minute + 1) * 60_000).toISOString()
    const schedule = compileSetupSchedule(incumbentXenonServingPolicy, v60)

    const w1 = schedule.entryWindowFor(session, at(1), 2)!
    const w29 = schedule.entryWindowFor(session, at(29), 2)!
    const w45 = schedule.entryWindowFor(session, at(45), 2)!

    expect(schedule.allowsConcurrentWindow(session, w1, at(2), 2)).toBe(true)
    expect(schedule.allowsConcurrentWindow(session, w1, at(29), 2)).toBe(false)
    expect(schedule.allowsConcurrentWindow(session, w29, at(1), 2)).toBe(true)
    expect(schedule.allowsConcurrentWindow(session, w29, at(45), 2)).toBe(false)
    expect(schedule.allowsConcurrentWindow(session, w45, at(1), 2)).toBe(true)
    expect(schedule.allowsConcurrentWindow(session, w45, at(29), 2)).toBe(true)
    expect(xenonEntryWindow(session, v60, at(29))).toEqual({
      startAt: w29.startAt,
      endAt: w29.endAt,
      lastRangeEndAt: w29.lastRangeEndAt,
    })
  })

  test('all 9 entry tags preserve admission mode, semantics, session windows, and hold limits identically', () => {
    for (const tag of XENON_ORDER_TAGS) {
      const setup = requireSetupByTag(incumbentXenonServingPolicy, tag)
      const leg = requireIncumbentLeg(tag)
      expect(resolveV59XenonAdmissionMode({ protocol: v60, tag })).toBe(setup.admissionModeFor(v60))
      expect(resolveV59XenonAdmissionMode({ protocol: v59, tag })).toBe(
        usesXenonVetoes(v59) ? 'VETO_ONLY' : 'CONVICTION',
      )

      const semantics = Result.getOrThrow(mapXenonTagToSemantics(tag))
      expect(semantics).toEqual({
        sleeveFamily: leg.sleeveFamily,
        basketRole: leg.role,
        sessionWindow: leg.baseSessionWindow,
      })

      expect(xenonWaveBaseHoldMinutes(tag)).toBe(leg.baseHoldMinutes)
      for (const minute of [1, 29, 45, 180, 315]) {
        expect(effectiveXenonHoldMinutes({ tag, effectiveMinute: minute, totalMinutes: 390 })).toBe(
          setup.effectiveHoldMinutes({ tag, effectiveMinute: minute, totalMinutes: 390 }),
        )
        expect(
          resolveXenonV60SessionWindow({
            tag,
            signalMinute: minute,
            effectiveHoldMinutes: 90,
            policyBaseHoldMinutes: leg.baseHoldMinutes,
          }),
        ).toBe(
          setup.resolveSessionWindow({
            tag,
            signalMinute: minute,
            effectiveHoldMinutes: 90,
            policyBaseHoldMinutes: leg.baseHoldMinutes,
          }),
        )
      }
    }
  })

  test('extracted management rules match exit-advice zone, cached recheck, and stillApplies behavior', () => {
    const windowBars = {
      postFillBarCount: 6,
      reachedSustainedWinner30bp: true,
      effectivePeakNetBps: 40,
      barConfirmedGivebackBps: 18,
      failedConfirmedByBars: false,
      estimatedRoundTripFeeBps: 2,
    }
    const quoteState = {
      netUnrealizedBps: 18,
      elapsedHoldMinutes: 12,
      spreadCondition: 'TIGHT' as const,
      depthCondition: 'ADEQUATE' as const,
    }
    const facts = {
      symbol: 'NVDA',
      positionSide: 'LONG' as const,
      quantityAtoms: '10000000000',
      fillBasisPriceMicros: '100000000',
      estimatedRoundTripFeeBps: 2,
      sustainedPeakFavorableExcursionBps: 40,
      peakFavorableExcursionBps: 40,
      barConfirmedGivebackBps: 18,
      elapsedHoldMinutes: 12,
      reachedSustainedWinner30bp: true,
      spreadCondition: 'TIGHT' as const,
      depthCondition: 'ADEQUATE' as const,
      actionableZone: 'SUSTAINED_WINNER' as const,
    }
    const quote = {
      symbol: 'NVDA',
      bidPrice: 100.2,
      askPrice: 100.21,
      bidSize: 500,
      askSize: 500,
      eventAt: '2026-12-31T15:00:00.000Z',
    } as unknown as Parameters<typeof exitAdviceStillApplies>[1]

    const expectedZone = recheckJevExitAdviceActionableZone(windowBars, quoteState)
    expect(defaultExitAdviceManagementRule.recheckCachedZone(windowBars, quoteState)).toBe(expectedZone)
    expect(defaultExitAdviceManagementRule.isActionableZone(expectedZone)).toBe(
      isActionableExitAdviceZone(expectedZone),
    )
    expect(defaultExitAdviceManagementRule.stillApplies(facts, quote)).toBe(
      exitAdviceStillApplies(facts as unknown as Parameters<typeof exitAdviceStillApplies>[0], quote),
    )
  })

  test('typed entry rules match buildV59XenonJevRequestFromEntryInput and evaluateV59XenonJevFilter across all 3 families', () => {
    const fixture = makeObservedEntryFixture()
    const { plan, requestedSymbols } = prepareObservedBatchRequests(fixture, {
      featureFlags: OBSERVED_ON_FLAGS,
    })
    const requested = plan.candidates.find((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(requested).toBeDefined()
    expect(requestedSymbols.length).toBeGreaterThan(0)
    if (requested?.status !== JevCandidatePlanStatus.Requested) return

    const xenonCandidate = requested.request.request.numericalState['xenonCandidate'] as {
      readonly tag: (typeof XENON_ORDER_TAGS)[number]
      readonly side: 'LONG' | 'SHORT'
    }
    const setup = requireSetupByTag(incumbentXenonServingPolicy, xenonCandidate.tag)
    expect(setup.entry.present).toBe(buildV59XenonJevRequestFromEntryInput)

    const viaRule = Result.getOrThrow(setup.entry.present(structuredClone(requested.request.request)))
    const viaDirect = Result.getOrThrow(
      buildV59XenonJevRequestFromEntryInput(structuredClone(requested.request.request)),
    )
    expect(viaRule.jevRequestHash).toBe(viaDirect.jevRequestHash)
    expect(viaRule.chartHash).toBe(viaDirect.chartHash)
    expect(viaRule.policyHash).toBe(viaDirect.policyHash)

    const preparedClaim = Result.getOrThrow(
      prepareClaimedEntry({
        requestId: 'req-parity-1',
        input: requested.request.request,
        observedAt: requested.request.observedAt,
        expiresAt: requested.request.expiresAt,
        claimedAt: requested.request.observedAt,
      }),
    )
    expect(preparedClaim.xenonPrepared?.jevRequestHash).toBe(viaDirect.jevRequestHash)

    // Verify interpret parity across all 3 incumbent families (admit + malformed fail-closed).
    const admitRaw = makeV59Response(viaDirect.jevRequest)
    for (const familySetup of [openingDirectionalSetup, openingPairSetup, rollingSetup]) {
      const sampleTag = familySetup.tags[0]!
      const interpretFacts = {
        protocol: v60,
        symbol: requested.symbol,
        tag: sampleTag,
        side: xenonCandidate.side,
      }
      for (const rawResponse of [admitRaw, { broken: true }]) {
        const expected = evaluateV59XenonJevFilter({
          admission: familySetup.admissionModeFor(v60),
          protocol: v60,
          request: viaDirect.jevRequest,
          rawResponse,
          symbol: requested.symbol,
          tag: sampleTag,
          side: xenonCandidate.side,
        })
        const actual = familySetup.entry.interpret(
          { request: viaDirect.jevRequest, response: rawResponse },
          interpretFacts,
        )
        expect(actual).toEqual(expected)
      }
      expect(
        familySetup.entry.interpret({ request: viaDirect.jevRequest, response: { broken: true } }, interpretFacts)
          .admitted,
      ).toBe(false)
    }
  })

  test('typed exit rules match buildJevExitAdviceRequest and evaluateJevExitAdviceResponse on EXIT, HOLD, and malformed responses', () => {
    const facts = makeExitAdviceFacts()
    expect(defaultExitAdviceJevRule.present).toBe(buildJevExitAdviceRequest)
    const viaRule = Result.getOrThrow(rollingSetup.exit.present(facts))
    const viaDirect = Result.getOrThrow(buildJevExitAdviceRequest(facts))
    expect(viaRule.requestHash).toBe(viaDirect.requestHash)
    expect(viaRule.request).toEqual(viaDirect.request)

    const rawExit = makeExitAdviceRawResponse(viaDirect.request, 0.9)
    const rawHold = makeExitAdviceRawResponse(viaDirect.request, 0.3)
    for (const rawResponse of [rawExit, rawHold, { broken: true }]) {
      expect(rollingSetup.exit.interpret({ request: viaRule.request, response: rawResponse }, facts)).toEqual(
        evaluateJevExitAdviceResponse({ facts, request: viaDirect.request, rawResponse }),
      )
    }
    expect(rollingSetup.exit.interpret({ request: viaRule.request, response: { broken: true } }, facts).action).toBe(
      'HOLD',
    )
  })

  test('end-to-end incumbent batch matches cold wire bytes/hashes, keeps exclusions off batchId, skips excluded dispatches, and reconciles saved audit', async () => {
    const fixture = makeObservedEntryFixture()
    const { prepared, plan, requestedSymbols, builtBySymbol } = prepareObservedBatchRequests(fixture, {
      featureFlags: OBSERVED_ON_FLAGS,
    })

    // Cold reproduction produces the exact same batchId and candidate list bit-for-bit.
    const reproduced = Result.getOrThrow(
      reproduceJevTradingSignalBatch(fixture.observation.payload, plan, { featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(reproduced.batchId).toBe(plan.batchId)
    expect(reproduced.questionSetHash).toBe(plan.questionSetHash)
    expect(reproduced.candidates).toEqual(plan.candidates)

    // Wire capture dispatches ONLY Requested candidates and matches cold request bytes/hashes.
    const { bodies, outcome } = await captureXenonWire(prepared)
    Result.getOrThrow(outcome)
    expect(requestedSymbols.length).toBeGreaterThan(0)
    expect(bodies).toHaveLength(requestedSymbols.length)
    const remainingBodies = [...bodies]
    for (const candidate of plan.candidates) {
      if (candidate.status !== JevCandidatePlanStatus.Requested) continue
      const cold = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(structuredClone(candidate.request.request)))
      const { body, requestHash } = Result.getOrThrow(prepareJevRequest(cold.jevRequest))
      const built = builtBySymbol.get(candidate.symbol)
      expect(built).toBeDefined()
      expect(requestHash).toBe(built!.jevRequestHash)
      expect(cold.chartHash).toBe(built!.chartHash)
      const index = remainingBodies.indexOf(body)
      expect(index).toBeGreaterThanOrEqual(0)
      remainingBodies.splice(index, 1)
    }
    expect(remainingBodies).toHaveLength(0)

    // In-memory side-channel exposes first-decisive exclusions without altering batchId.
    const exclusions = selectionExclusionsForPreparedBatch(prepared)
    expect(exclusions.length).toBeGreaterThan(0)
    for (const symbol of requestedSymbols) {
      expect(exclusions.some((entry) => entry.symbol === symbol)).toBe(false)
    }

    // Reporting/replay helper reconciles directly from the saved plan.
    const audit = auditSavedJevBatchAttempt({
      plan,
      selectionExclusions: exclusions,
      selectedSymbols: [requestedSymbols[0]!],
      targetPlanStatus: 'PLANNED',
      verifiedInputsAvailable: true,
    })
    expect(audit.totalChecks).toBe(plan.candidates.length)
    expect(audit.selectedCount + audit.exclusions.length).toBe(plan.candidates.length)
    const auditBySymbol = new Map(audit.exclusions.map((entry) => [entry.symbol, entry]))
    for (const symbol of requestedSymbols.slice(1)) {
      expect(auditBySymbol.get(symbol)).toMatchObject({
        category: 'UNKNOWN',
        stage: 'UNRESOLVED_ATTEMPT',
      })
    }
  })

  test('schedule compilation is policy-scoped, frozen, and matches Date.parse across leap-year, DST, ISO-Z, and non-standard sessions', () => {
    const first = compileSetupSchedule(incumbentXenonServingPolicy, v60)
    const second = compileSetupSchedule(incumbentXenonServingPolicy, v60)
    expect(second).toBe(first)
    expect(Object.isFrozen(first)).toBe(true)

    const freshPolicy = compileServingPolicy([openingDirectionalSetup, openingPairSetup, rollingSetup], {
      requiredTags: XENON_ORDER_TAGS,
      maxAdmittedGroupsPerBatch: 4,
      maxAdmittedLegsPerBatch: 12,
    })
    expect(Object.isFrozen(freshPolicy)).toBe(true)
    const freshSchedule = compileSetupSchedule(freshPolicy, v60)
    expect(Object.isFrozen(freshSchedule)).toBe(true)
    expect(freshSchedule).not.toBe(first)
    expect(freshSchedule.policyVersionHash).toBe(first.policyVersionHash)

    const sessions: readonly { readonly openAt: string; readonly closeAt: string; readonly rangeEndAt: string }[] = [
      // Leap year 2024-02-29 (390m)
      {
        openAt: '2024-02-29T14:30:00.000Z',
        closeAt: '2024-02-29T21:00:00.000Z',
        rangeEndAt: '2024-02-29T14:32:00.000Z',
      },
      // Century leap year 2000-02-29 with non-.000 ISO-Z strings (390m)
      { openAt: '2000-02-29T14:30:00Z', closeAt: '2000-02-29T21:00:00Z', rangeEndAt: '2000-02-29T14:32:00Z' },
      // Non-leap Feb 28 (390m) with non-.000 ISO-Z rangeEndAt
      { openAt: '2026-02-28T14:30:00.000Z', closeAt: '2026-02-28T21:00:00.000Z', rangeEndAt: '2026-02-28T14:32:00Z' },
      // US spring-forward & fall-back DST dates (390m)
      {
        openAt: '2026-03-09T13:30:00.000Z',
        closeAt: '2026-03-09T20:00:00.000Z',
        rangeEndAt: '2026-03-09T13:32:00.000Z',
      },
      {
        openAt: '2026-11-02T14:30:00.000Z',
        closeAt: '2026-11-02T21:00:00.000Z',
        rangeEndAt: '2026-11-02T14:32:00.000Z',
      },
      // Standard non-.000 ISO-Z check
      { openAt: '2026-12-31T14:30:00.000Z', closeAt: '2026-12-31T21:00:00.000Z', rangeEndAt: '2026-12-31T14:32:00Z' },
      // Non-standard session lengths: 351m, 216m, 60m
      {
        openAt: '2026-06-15T13:30:00.000Z',
        closeAt: '2026-06-15T19:21:00.000Z',
        rangeEndAt: '2026-06-15T13:32:00.000Z',
      },
      {
        openAt: '2026-06-16T13:30:00.000Z',
        closeAt: '2026-06-16T17:06:00.000Z',
        rangeEndAt: '2026-06-16T13:32:00.000Z',
      },
      {
        openAt: '2026-06-17T13:30:00.000Z',
        closeAt: '2026-06-17T14:30:00.000Z',
        rangeEndAt: '2026-06-17T13:32:00.000Z',
      },
    ]

    for (const s of sessions) {
      const session = { openAt: s.openAt, closeAt: s.closeAt } as MarketCalendarSession
      const openMs = Date.parse(s.openAt)
      const closeMs = Date.parse(s.closeAt)
      const totalMinutes = (closeMs - openMs) / 60_000
      const expectedOrig = referenceOriginatingMinute(1, 2, v60, totalMinutes)
      const win = first.entryWindowFor(session, s.rangeEndAt)
      const freshWin = freshSchedule.entryWindowFor(session, s.rangeEndAt)
      expect(freshWin).toEqual(win)
      if (expectedOrig === null) {
        expect(win).toBeNull()
      } else {
        expect(win?.originatingMinute).toBe(expectedOrig)
        expect(win?.startAt).toBe(new Date(openMs + (expectedOrig + 1) * 60_000).toISOString())
        expect(win?.endAt).toBe(s.rangeEndAt)
      }
      const nextDue = first.nextDueAtMs(session, v60.decisionDelaySeconds, openMs)
      expect(freshSchedule.nextDueAtMs(session, v60.decisionDelaySeconds, openMs)).toBe(nextDue)
      let expectedNextDue: number | null = null
      for (let minute = 0; minute < totalMinutes; minute += 1) {
        if (referenceOriginatingMinute(minute, 2, v60, totalMinutes) !== null) {
          expectedNextDue = openMs + (minute + 1) * 60_000 + v60.decisionDelaySeconds * 1000
          break
        }
      }
      expect(nextDue).toBe(expectedNextDue)
    }
  })
})
