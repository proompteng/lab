import { describe, expect, test } from 'bun:test'
import { Effect, Exit, Result, Schema } from 'effect'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { MarketCalendarObservationSchema } from '../../../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../../../broker/alpaca/normalizers'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../../../broker/identity'
import { verifyBehaviorHash, verifyParameterHash, type EmbeddedBuildMetadata } from '../../../build'
import { makeStrategyProtocolHashResult } from '../../../contracts'
import {
  BrokerAccess,
  decodeCapitalGrantRecord,
  grantedCapitalAuthority,
  makeCapitalGrantRecord,
  makeExecutionAuthority,
} from '../../../execution/authority'
import {
  decideCapitalGrantActivation,
  decideObserveGeneration,
  deriveResearchCapitalGrantGeneration,
  validateCapitalGrantPrepareGeneration,
  validateCapitalGrantSourceAuthority,
  validateLatestExactReconciliation,
  validateMutationCoverage,
  validateResearchCapitalGrantGenerationReplay,
  validateResearchCapitalGrantProof,
} from '../../../execution/capital-grant-algebra'
import {
  capitalActivationRequiresQualificationEvidence,
  decodeCapitalActivationRequestResult,
  makeCapitalActivationRequest,
  makeResearchCapitalActivationRequest,
  makeResearchCapitalPlanHash,
  researchCapitalGenerationIsBoundToRequest,
  researchCapitalGrantProof,
} from '../../../execution/configuration'
import {
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
  executionIntentSchemaVersion,
  type AuthorityState,
  type Intent,
} from '../../../execution/contracts'
import { legacyAuthorityStateSchemaVersion } from '../../../execution/legacy-wire'
import { validateIntentAuthorityBinding } from '../../../execution/mutation-authority/binding'
import { canonicalHashV1Result, sha256 } from '../../../hash'
import { regularEquitySessions } from '../../../market-hours'
import { IsoDateSchema } from '../../../schemas'
import { activeStrategyName } from '../../../strategy'
import { XENON_ORDER_TAGS } from '../../../strategy/xenon-intraday-core/signals'
import { operationalReliabilityPolicy } from '../../../system-assessment/operational-period'
import { utcInstantFromEpochMillis } from '../../../time'
import { JevAcceptanceVersion, jevAcceptanceProtocolHash } from '../../acceptance'
import {
  authenticateJevResponse,
  isPreparedJevRequestObject,
  jevModel,
  type JevRequest,
  type JevResponse,
} from '../../contract'
import { inspectIndexedPng } from '../../annotated-chart-renderer'
import { validateSetupExitAdviceRequest } from '../../exit-advice'
import { JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN, JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION } from '../../exit-advice-policy'
import { jevMaximumHoldDueAt, jevProtectiveStopCrossed } from '../../exit'
import { activeJevProtocolDocument, candidateJevProtocolV60OrderFlowDocument } from '../../protocol'
import {
  SingleStageChartLegendSchema,
  SingleStageQuestionSchema,
  checkSingleStageStateValue,
  lintSingleStageQuestions,
  type SingleStageJaggednessLintIssue,
} from '../../single-stage-kernel'
import {
  boundAdmittedSetupGroups,
  compileServingPolicy,
  compileServingPolicyResult,
  compileSetupSchedule,
  defaultExitAdviceManagementRule,
  deriveRequiredHistoryFromPolicy,
  incumbentXenonServingPolicy,
  lookupSetupById,
  lookupSetupByTag,
  openingDirectionalSetup,
  openingPairSetup,
  requireSetupById,
  requireSetupByTag,
  resolveSetupGroupConflicts,
  rollingSetup,
  type ProposalBatch,
  type ProposalLeg,
  type VerifiedAnswer,
} from '../index'
import {
  ORB_ENTRY_CHOICE_COMPANION_NOULS,
  ORB_ENTRY_QUESTION_NAMES,
  ORB_EXIT_CHOICE_COMPANION_NOULS,
  ORB_EXIT_QUESTION_NAMES,
  OPENING_RANGE_ENTRY_QUESTIONS,
  OPENING_RANGE_EXIT_QUESTIONS,
  OPENING_RANGE_TAGS,
  compileResearchOpeningRangePolicy,
  computeOpeningRangeOrderFlowEvidence,
  createOpeningRangeBreakoutSetup,
  defaultOpeningRangeBreakoutParameters,
  evaluateFrozenRangeReentryCheckpoint,
  evaluateOpeningRangeBreakout,
  openingRangeBreakoutEntryRule,
  openingRangeBreakoutExitRule,
  openingRangeBreakoutRegistration,
  openingRangeBreakoutSetup,
  presentOpeningRangeEntryFacts,
  presentOpeningRangeManagementFacts,
  toOpeningRangeProposalBatches,
  type OpeningRangeBar,
  type OpeningRangeBreakoutParameters,
  type OpeningRangeEntryFacts,
  type OpeningRangeEvaluationInput,
  type OpeningRangeManagementFacts,
  type OpeningRangeQuote,
} from './index'

const REGULAR_DATE = Schema.decodeUnknownSync(IsoDateSchema)('2026-10-15')
const EARLY_CLOSE_DATE = Schema.decodeUnknownSync(IsoDateSchema)('2026-11-27')

const makeCalendar = (date: typeof REGULAR_DATE, open: string, close: string) =>
  Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
    Result.getOrThrow(
      normalizeMarketCalendarResult([{ session_open: '0400', session_close: '2000', date, open, close }], {
        start: date,
        end: date,
      }),
    ),
  )

const regularCalendar = makeCalendar(REGULAR_DATE, '09:30', '16:00')
const earlyCloseCalendar = makeCalendar(EARLY_CLOSE_DATE, '09:30', '13:00')
const regularSession = regularEquitySessions(regularCalendar)[0]!
const earlyCloseSession = regularEquitySessions(earlyCloseCalendar)[0]!

const minuteIso = (openAt: string, offsetMinutes: number, extraMs = 0): string =>
  utcInstantFromEpochMillis(Date.parse(openAt) + offsetMinutes * 60_000 + extraMs)

const buildBars = (input: {
  readonly symbol: string
  readonly openAt: string
  readonly postRangeCloses: readonly number[]
  readonly skipMinutes?: readonly number[]
  readonly overrides?: readonly OpeningRangeBar[]
}): readonly OpeningRangeBar[] => {
  const skip = new Set(input.skipMinutes ?? [])
  const bars: OpeningRangeBar[] = []
  for (let m = 0; m < 15; m += 1) {
    if (skip.has(m)) continue
    const ingestedAt = minuteIso(input.openAt, m + 1, 200)
    bars.push({
      symbol: input.symbol,
      eventAt: minuteIso(input.openAt, m),
      ingestedAt,
      availableAt: ingestedAt,
      channel: 'bars',
      final: true,
      open: 100.5,
      high: m === 4 ? 101.0 : 100.75,
      low: m === 9 ? 100.0 : 100.25,
      close: m === 14 ? 100.6 : 100.5,
      volume: 10_000,
      sourceOffset: String(100 + m),
    })
  }
  for (let i = 0; i < input.postRangeCloses.length; i += 1) {
    const m = 15 + i
    if (skip.has(m)) continue
    const close = input.postRangeCloses[i]!
    const ingestedAt = minuteIso(input.openAt, m + 1, 200)
    bars.push({
      symbol: input.symbol,
      eventAt: minuteIso(input.openAt, m),
      ingestedAt,
      availableAt: ingestedAt,
      channel: 'bars',
      final: true,
      open: close - 0.05,
      high: close + 0.1,
      low: close - 0.1,
      close,
      volume: 15_000,
      sourceOffset: String(200 + i),
    })
  }
  if (input.overrides !== undefined) bars.push(...input.overrides)
  return bars
}

const freshQuote = (symbol: string, observedAt: string, bidPrice: number, askPrice: number): OpeningRangeQuote => {
  const eventAt = utcInstantFromEpochMillis(Date.parse(observedAt) - 500)
  return { symbol, eventAt, ingestedAt: eventAt, bidPrice, askPrice, bidSize: 500, askSize: 500 }
}

const buildInput = (
  overrides: Partial<OpeningRangeEvaluationInput> &
    Pick<OpeningRangeEvaluationInput, 'observedAt' | 'bars' | 'latestQuotes'>,
): OpeningRangeEvaluationInput => ({
  sessionDate: REGULAR_DATE,
  calendar: regularCalendar,
  reentry: { sessionClosedRoundTrips: [], sessionIncompleteSymbols: [] },
  funding: {
    availableBuyingPowerMicros: '50000000000',
    minimumOrderNotionalMicros: '1000000000',
    targetOrderNotionalUsd: 10_000,
    maxConcurrentPositions: 4,
    occupiedSymbols: [],
    shortEligibleSymbols: ['AAPL', 'NVDA'],
  },
  ...overrides,
})

const singleSymbolParams = (
  symbol: string,
  overrides?: Partial<OpeningRangeBreakoutParameters>,
): OpeningRangeBreakoutParameters => ({
  ...defaultOpeningRangeBreakoutParameters,
  candidateSymbols: [symbol],
  ...overrides,
})

const dispatchVerified = (
  built: { readonly request: JevRequest; readonly requestHash: string },
  response: JevResponse,
  options?: { readonly omitHashes?: boolean },
): VerifiedAnswer<JevRequest, JevResponse> => {
  const responseHash = Result.getOrThrow(canonicalHashV1Result(response))
  const authenticated = authenticateJevResponse(built.requestHash, responseHash, response)
  if (options?.omitHashes === true) {
    return { request: built.request, response: authenticated }
  }
  return {
    request: built.request,
    requestHash: built.requestHash,
    responseHash,
    response: authenticated,
  }
}

const makeEntryResponse = (approve: boolean): JevResponse => {
  const scoreQ = OPENING_RANGE_ENTRY_QUESTIONS[ORB_ENTRY_QUESTION_NAMES.directionalConviction]!
  const legend =
    scoreQ.type === 'score'
      ? Object.fromEntries(scoreQ.criteria.map((criterion, index) => [String(index), criterion]))
      : {}
  return approve
    ? {
        model: jevModel,
        usage: { input_tokens: 180, output_tokens: 45 },
        answers: {
          [ORB_ENTRY_QUESTION_NAMES.evidenceIdentifiable]: { type: 'noul', noul: 0.9 },
          [ORB_ENTRY_QUESTION_NAMES.breakoutStructure]: {
            type: 'choice',
            choice: 'clean_expansion',
            confidence: 0.85,
            probabilities: {
              clean_expansion: 0.72,
              orderly_followthrough: 0.18,
              choppy_rejection: 0.06,
              exhausted_extension: 0.04,
            },
          },
          [ORB_ENTRY_QUESTION_NAMES.directionalConviction]: {
            type: 'score',
            score: 3.4,
            confidence: 0.85,
            probabilities: { '0': 0.02, '1': 0.04, '2': 0.1, '3': 0.2, '4': 0.64 },
            legend,
          },
          [ORB_ENTRY_QUESTION_NAMES.falseBreakoutRisk]: { type: 'noul', noul: 0.15 },
        },
      }
    : {
        model: jevModel,
        usage: { input_tokens: 180, output_tokens: 45 },
        answers: {
          [ORB_ENTRY_QUESTION_NAMES.evidenceIdentifiable]: { type: 'noul', noul: 0.88 },
          [ORB_ENTRY_QUESTION_NAMES.breakoutStructure]: {
            type: 'choice',
            choice: 'choppy_rejection',
            confidence: 0.82,
            probabilities: {
              clean_expansion: 0.05,
              orderly_followthrough: 0.1,
              choppy_rejection: 0.7,
              exhausted_extension: 0.15,
            },
          },
          [ORB_ENTRY_QUESTION_NAMES.directionalConviction]: {
            type: 'score',
            score: 1.0,
            confidence: 0.8,
            probabilities: { '0': 0.3, '1': 0.45, '2': 0.2, '3': 0.05, '4': 0.0 },
            legend,
          },
          [ORB_ENTRY_QUESTION_NAMES.falseBreakoutRisk]: { type: 'noul', noul: 0.78 },
        },
      }
}

const makeExitResponse = (exit: boolean): JevResponse => ({
  model: jevModel,
  usage: { input_tokens: 150, output_tokens: 35 },
  answers: {
    [ORB_EXIT_QUESTION_NAMES.evidenceIdentifiable]: { type: 'noul', noul: 0.9 },
    [ORB_EXIT_QUESTION_NAMES.reentryPosture]: {
      type: 'choice',
      choice: exit ? 'failed_breakout' : 'shallow_retest',
      confidence: 0.85,
      probabilities: exit
        ? { failed_breakout: 0.78, shallow_retest: 0.12, stalled_inside_band: 0.1 }
        : { failed_breakout: 0.12, shallow_retest: 0.72, stalled_inside_band: 0.16 },
    },
    [ORB_EXIT_QUESTION_NAMES.rangeFailureConfirmed]: { type: 'noul', noul: exit ? 0.85 : 0.2 },
  },
})

const makeGenericGroup = (
  setup: { readonly ref: ProposalLeg['setupRef']; readonly requiresCompletePair: boolean },
  groupKey: string,
  priority: number,
  legs: readonly {
    readonly symbol: string
    readonly side: 'LONG' | 'SHORT'
    readonly role?: string
  }[],
): ProposalBatch<ProposalLeg> => ({
  kind: 'PROPOSAL',
  setupRef: setup.ref,
  groupKey,
  priority,
  requiresCompletePair: setup.requiresCompletePair,
  legs: legs.map((leg) => ({
    setupRef: setup.ref,
    symbol: leg.symbol,
    side: leg.side,
    ...(leg.role === undefined ? {} : { role: leg.role }),
  })),
})

describe('opening-range breakout setup over generic typed Jev setup boundary', () => {
  test('proposes LONG and SHORT strictly after 17 completed minutes + decision delay; equality resets confirmation', () => {
    const setup = createOpeningRangeBreakoutSetup({ candidateSymbols: ['AAPL'] })
    const longBars = buildBars({ symbol: 'AAPL', openAt: regularSession.openAt, postRangeCloses: [101.25, 101.4] })

    const tooEarlyAt = minuteIso(regularSession.openAt, 17, 999)
    const early = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: tooEarlyAt,
        bars: longBars,
        latestQuotes: { AAPL: freshQuote('AAPL', tooEarlyAt, 101.39, 101.41) },
      }),
    )
    expect(early.kind).toBe('ABSTENTION')
    if (early.kind === 'ABSTENTION') expect(early.reason).toBe('BEFORE_FIRST_EVALUATION')

    const readyAt = minuteIso(regularSession.openAt, 17, 1_000)
    const longRes = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: longBars,
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(longRes.kind).toBe('PROPOSAL')
    if (longRes.kind !== 'PROPOSAL') return
    expect(longRes.proposals[0]?.direction).toBe('LONG')
    expect(longRes.proposals[0]?.side).toBe('LONG')
    expect(longRes.proposals[0]?.role).toBe('DIRECTIONAL_CORE')
    expect(longRes.proposals[0]?.tag).toBe(OPENING_RANGE_TAGS.long)
    expect(longRes.proposals[0]?.facts.frozenRange.barCount).toBe(15)
    expect(longRes.proposals[0]?.facts.frozenRange.high).toBe(101.0)
    expect(longRes.proposals[0]?.facts.frozenRange.low).toBe(100.0)

    const shortBars = buildBars({ symbol: 'NVDA', openAt: regularSession.openAt, postRangeCloses: [99.8, 99.6] })
    const shortRes = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('NVDA'),
      buildInput({
        observedAt: readyAt,
        bars: shortBars,
        latestQuotes: { NVDA: freshQuote('NVDA', readyAt, 99.59, 99.61) },
      }),
    )
    expect(shortRes.kind).toBe('PROPOSAL')
    if (shortRes.kind === 'PROPOSAL') {
      expect(shortRes.proposals[0]?.direction).toBe('SHORT')
      expect(shortRes.proposals[0]?.side).toBe('SHORT')
      expect(shortRes.proposals[0]?.tag).toBe(OPENING_RANGE_TAGS.short)
    }

    // Equality with range high resets confirmation streak.
    const eqHighBars = buildBars({
      symbol: 'AAPL',
      openAt: regularSession.openAt,
      postRangeCloses: [101.2, 101.0, 101.3, 101.5],
    })
    const eqHighRes = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: eqHighBars,
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 100.99, 101.01) },
      }),
    )
    expect(eqHighRes.kind).toBe('ABSTENTION')
    if (eqHighRes.kind === 'ABSTENTION') expect(eqHighRes.exclusions[0]?.reason).toBe('EQUALITY_RESET')

    // Equality with range low also resets confirmation streak.
    const eqLowBars = buildBars({
      symbol: 'NVDA',
      openAt: regularSession.openAt,
      postRangeCloses: [99.8, 100.0, 99.7, 99.5],
    })
    const eqLowRes = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('NVDA'),
      buildInput({
        observedAt: readyAt,
        bars: eqLowBars,
        latestQuotes: { NVDA: freshQuote('NVDA', readyAt, 99.99, 100.01) },
      }),
    )
    expect(eqLowRes.kind).toBe('ABSTENTION')
    if (eqLowRes.kind === 'ABSTENTION') expect(eqLowRes.exclusions[0]?.reason).toBe('EQUALITY_RESET')

    const at18 = minuteIso(regularSession.openAt, 18, 1_000)
    const oneBarAfter = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: at18,
        bars: eqHighBars,
        latestQuotes: { AAPL: freshQuote('AAPL', at18, 101.29, 101.31) },
      }),
    )
    expect(oneBarAfter.kind).toBe('ABSTENTION')
    if (oneBarAfter.kind === 'ABSTENTION') expect(oneBarAfter.exclusions[0]?.reason).toBe('NO_CONFIRMED_BREAKOUT')

    const at19 = minuteIso(regularSession.openAt, 19, 1_000)
    const twoBarsAfter = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: at19,
        bars: eqHighBars,
        latestQuotes: { AAPL: freshQuote('AAPL', at19, 101.49, 101.51) },
      }),
    )
    expect(twoBarsAfter.kind).toBe('PROPOSAL')
  })

  test('handles missing bar, late correction, early close, pause, occupied, short eligibility, reentry, and funding constraints', () => {
    const setup = openingRangeBreakoutSetup
    const readyAt = minuteIso(regularSession.openAt, 17, 1_000)

    const missingOr = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: buildBars({
          symbol: 'AAPL',
          openAt: regularSession.openAt,
          postRangeCloses: [101.2, 101.4],
          skipMinutes: [5],
        }),
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(missingOr.kind).toBe('ABSTENTION')
    if (missingOr.kind === 'ABSTENTION') expect(missingOr.exclusions[0]?.reason).toBe('MISSING_OPENING_RANGE_BAR')

    const missingConfirm = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: buildBars({
          symbol: 'AAPL',
          openAt: regularSession.openAt,
          postRangeCloses: [101.2, 101.4],
          skipMinutes: [16],
        }),
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(missingConfirm.kind).toBe('ABSTENTION')
    if (missingConfirm.kind === 'ABSTENTION')
      expect(missingConfirm.exclusions[0]?.reason).toBe('MISSING_CONFIRMATION_BAR')

    // Late updatedBars revision arriving after observedAt is ignored.
    const lateCorrection: OpeningRangeBar = {
      symbol: 'AAPL',
      eventAt: minuteIso(regularSession.openAt, 16),
      ingestedAt: minuteIso(regularSession.openAt, 17, 5_000),
      availableAt: minuteIso(regularSession.openAt, 17, 5_000),
      channel: 'updatedBars',
      final: true,
      open: 101.2,
      high: 101.3,
      low: 100.4,
      close: 100.5,
      volume: 16_000,
      sourceOffset: '999',
    }
    const withLate = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: buildBars({
          symbol: 'AAPL',
          openAt: regularSession.openAt,
          postRangeCloses: [101.25, 101.4],
          overrides: [lateCorrection],
        }),
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(withLate.kind).toBe('PROPOSAL')

    // Early close cutoff (13:00 ET minus 15m)
    const earlyAt = minuteIso(earlyCloseSession.closeAt, -15)
    const earlyClosed = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        sessionDate: EARLY_CLOSE_DATE,
        calendar: earlyCloseCalendar,
        observedAt: earlyAt,
        bars: buildBars({
          symbol: 'AAPL',
          openAt: earlyCloseSession.openAt,
          postRangeCloses: Array.from({ length: 196 }, () => 101.5),
        }),
        latestQuotes: { AAPL: freshQuote('AAPL', earlyAt, 101.49, 101.51) },
      }),
    )
    expect(earlyClosed.kind).toBe('ABSTENTION')
    if (earlyClosed.kind === 'ABSTENTION') expect(earlyClosed.reason).toBe('AFTER_ENTRY_CUTOFF')

    // Pause during opening range, pause during confirmation bar, occupied, short eligibility, reentry, funding.
    const baseBars = buildBars({ symbol: 'AAPL', openAt: regularSession.openAt, postRangeCloses: [101.25, 101.4] })
    const pausedOr = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: baseBars,
        pauses: [
          {
            symbol: 'AAPL',
            startAt: minuteIso(regularSession.openAt, 4),
            endAt: minuteIso(regularSession.openAt, 4, 20_000),
            reason: 'LULD_OR',
          },
        ],
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(pausedOr.kind === 'ABSTENTION' && pausedOr.exclusions[0]?.reason).toBe('MARKET_PAUSE')

    const pausedConfirm = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: baseBars,
        pauses: [
          {
            symbol: 'AAPL',
            startAt: minuteIso(regularSession.openAt, 16),
            endAt: minuteIso(regularSession.openAt, 16, 20_000),
            reason: 'LULD',
          },
        ],
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(pausedConfirm.kind === 'ABSTENTION' && pausedConfirm.exclusions[0]?.reason).toBe('MARKET_PAUSE')

    const occupied = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: baseBars,
        funding: {
          availableBuyingPowerMicros: '50000000000',
          minimumOrderNotionalMicros: '1000000000',
          targetOrderNotionalUsd: 10_000,
          maxConcurrentPositions: 4,
          occupiedSymbols: ['AAPL'],
          shortEligibleSymbols: ['AAPL'],
        },
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(occupied.kind === 'ABSTENTION' && occupied.exclusions[0]?.reason).toBe('OCCUPIED_SYMBOL')

    const shortIneligible = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('MSFT'),
      buildInput({
        observedAt: readyAt,
        bars: buildBars({ symbol: 'MSFT', openAt: regularSession.openAt, postRangeCloses: [99.8, 99.6] }),
        latestQuotes: { MSFT: freshQuote('MSFT', readyAt, 99.59, 99.61) },
      }),
    )
    expect(shortIneligible.kind === 'ABSTENTION' && shortIneligible.exclusions[0]?.reason).toBe('SHORT_NOT_ELIGIBLE')

    const reentryBlocked = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: baseBars,
        reentry: {
          sessionClosedRoundTrips: [
            { symbol: 'AAPL', side: 'LONG', netPnlMicros: '-1000000', closedAt: minuteIso(regularSession.openAt, 10) },
          ],
          sessionIncompleteSymbols: [],
        },
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(reentryBlocked.kind === 'ABSTENTION' && reentryBlocked.exclusions[0]?.reason).toBe('REENTRY_BLOCKED')

    const unfunded = evaluateOpeningRangeBreakout(
      setup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: baseBars,
        funding: {
          availableBuyingPowerMicros: '500000000',
          minimumOrderNotionalMicros: '1000000000',
          targetOrderNotionalUsd: 10_000,
          maxConcurrentPositions: 4,
          occupiedSymbols: [],
          shortEligibleSymbols: ['AAPL'],
        },
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(unfunded.kind === 'ABSTENTION' && unfunded.exclusions[0]?.reason).toBe('INSUFFICIENT_FUNDING')
  })

  test('installs into generic shared registry & schedule with incumbent isolation and simultaneous conflict resolution', () => {
    const protocols = [candidateJevProtocolV60OrderFlowDocument, activeJevProtocolDocument]

    for (const protocol of protocols) {
      const servingSchedule = compileSetupSchedule(incumbentXenonServingPolicy, protocol)

      // Incumbent serving policy stays untouched and pays zero extra requests while ORB is inactive.
      expect(incumbentXenonServingPolicy.setups).toHaveLength(3)
      expect(incumbentXenonServingPolicy.setupByTag.size).toBe(XENON_ORDER_TAGS.length)
      expect(Result.isFailure(lookupSetupByTag(incumbentXenonServingPolicy, OPENING_RANGE_TAGS.long))).toBe(true)
      expect(Result.isFailure(lookupSetupByTag(incumbentXenonServingPolicy, OPENING_RANGE_TAGS.short))).toBe(true)
      expect(
        Result.isFailure(lookupSetupById(incumbentXenonServingPolicy, openingRangeBreakoutSetup.ref.setupId)),
      ).toBe(true)
      expect(servingSchedule.originatingMinuteFor(16, 390)).toBeNull()

      // Install ORB in an isolated research policy using the shared compileServingPolicy & compileSetupSchedule.
      const researchOnlyPolicy = compileServingPolicy([openingRangeBreakoutSetup], {
        requiredTags: openingRangeBreakoutSetup.tags,
      })
      const researchSchedule = compileSetupSchedule(researchOnlyPolicy, protocol)
      expect(deriveRequiredHistoryFromPolicy(researchOnlyPolicy).maxLookbackMinutes).toBe(17)
      expect(Result.getOrThrow(lookupSetupByTag(researchOnlyPolicy, OPENING_RANGE_TAGS.long))).toBe(
        openingRangeBreakoutSetup,
      )
      expect(requireSetupByTag(researchOnlyPolicy, OPENING_RANGE_TAGS.short)).toBe(openingRangeBreakoutSetup)
      expect(requireSetupById(researchOnlyPolicy, openingRangeBreakoutSetup.ref.setupId)).toBe(
        openingRangeBreakoutSetup,
      )
      expect(researchSchedule.originatingMinuteFor(15, 390)).toBeNull()
      expect(researchSchedule.originatingMinuteFor(16, 390)).toEqual({
        originatingMinute: 16,
        dueSetupIds: [openingRangeBreakoutSetup.ref.setupId],
      })

      // Full regular session (2026-10-15T13:30:00Z - 20:00:00Z, 390m):
      // zero-based firstMinute 16 -> 17 completed minutes -> 13:47:01.000Z.
      expect(researchSchedule.nextDueAtMs(regularSession, 1, Date.parse('2026-10-15T13:30:00.000Z'))).toBe(
        Date.parse('2026-10-15T13:47:01.000Z'),
      )
      expect(researchSchedule.entryWindowFor(regularSession, '2026-10-15T13:46:00.000Z')).toBeNull()
      expect(researchSchedule.entryWindowFor(regularSession, '2026-10-15T13:47:00.000Z')).toEqual({
        startAt: '2026-10-15T13:47:00.000Z',
        endAt: '2026-10-15T13:47:00.000Z',
        lastRangeEndAt: '2026-10-15T13:47:00.000Z',
        originatingMinute: 16,
        dueSetupIds: [openingRangeBreakoutSetup.ref.setupId],
      })
      const fullWindows = researchSchedule.scheduledWindowsForSession(regularSession, 1)
      expect(fullWindows[0]?.originatingMinute).toBe(16)
      expect(fullWindows[0]?.rangeEndAt).toBe('2026-10-15T13:47:00.000Z')
      expect(fullWindows[0]?.dueAtMs).toBe(Date.parse('2026-10-15T13:47:01.000Z'))
      expect(fullWindows.at(-1)?.originatingMinute).toBe(374)
      expect(fullWindows.at(-1)?.rangeEndAt).toBe('2026-10-15T19:45:00.000Z')
      expect(researchSchedule.originatingMinuteFor(375, 390)).toBeNull()

      // Short / early-close session (2026-11-27T14:30:00Z - 18:00:00Z, 210m):
      // zero-based firstMinute 16 -> 17 completed minutes -> 14:47:01.000Z.
      expect(researchSchedule.nextDueAtMs(earlyCloseSession, 1, Date.parse('2026-11-27T14:30:00.000Z'))).toBe(
        Date.parse('2026-11-27T14:47:01.000Z'),
      )
      expect(researchSchedule.entryWindowFor(earlyCloseSession, '2026-11-27T14:46:00.000Z')).toBeNull()
      expect(researchSchedule.entryWindowFor(earlyCloseSession, '2026-11-27T14:47:00.000Z')).toEqual({
        startAt: '2026-11-27T14:47:00.000Z',
        endAt: '2026-11-27T14:47:00.000Z',
        lastRangeEndAt: '2026-11-27T14:47:00.000Z',
        originatingMinute: 16,
        dueSetupIds: [openingRangeBreakoutSetup.ref.setupId],
      })
      const shortWindows = researchSchedule.scheduledWindowsForSession(earlyCloseSession, 1)
      expect(shortWindows[0]?.originatingMinute).toBe(16)
      expect(shortWindows[0]?.rangeEndAt).toBe('2026-11-27T14:47:00.000Z')
      expect(shortWindows[0]?.dueAtMs).toBe(Date.parse('2026-11-27T14:47:01.000Z'))
      expect(shortWindows.at(-1)?.originatingMinute).toBe(194)
      expect(shortWindows.at(-1)?.rangeEndAt).toBe('2026-11-27T17:45:00.000Z')
      expect(researchSchedule.originatingMinuteFor(195, 210)).toBeNull()
    }

    // Combined isolated policy with incumbent + ORB compiles cleanly and preserves all incumbent tags.
    const combinedPolicy = compileResearchOpeningRangePolicy({ includeIncumbent: true })
    expect(combinedPolicy.setups).toHaveLength(4)
    expect(combinedPolicy.setupByTag.size).toBe(XENON_ORDER_TAGS.length + 2)
    expect(Result.getOrThrow(lookupSetupByTag(combinedPolicy, OPENING_RANGE_TAGS.long))).toBe(openingRangeBreakoutSetup)
    expect(Result.isFailure(compileServingPolicyResult([openingRangeBreakoutSetup, openingRangeBreakoutSetup]))).toBe(
      true,
    )

    // Simultaneous incumbent proposal vs real ORB ProposalBatch via generic conflict resolution.
    const readyAt = minuteIso(regularSession.openAt, 17, 1_000)
    const multiEval = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      { ...defaultOpeningRangeBreakoutParameters, candidateSymbols: ['AAPL', 'MSFT'] },
      buildInput({
        observedAt: readyAt,
        bars: [
          ...buildBars({ symbol: 'AAPL', openAt: regularSession.openAt, postRangeCloses: [101.25, 101.4] }),
          ...buildBars({ symbol: 'MSFT', openAt: regularSession.openAt, postRangeCloses: [101.25, 101.4] }),
        ],
        latestQuotes: {
          AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41),
          MSFT: freshQuote('MSFT', readyAt, 101.39, 101.41),
        },
      }),
    )
    expect(multiEval.kind).toBe('PROPOSAL')
    if (multiEval.kind !== 'PROPOSAL') return
    const orbBatches = toOpeningRangeProposalBatches(multiEval, openingRangeBreakoutSetup.priority)
    expect(orbBatches.map((batch) => batch.groupKey)).toEqual([
      'opening-range-breakout:AAPL:ORB_15M_LONG',
      'opening-range-breakout:MSFT:ORB_15M_LONG',
    ])

    const incumbentPair = makeGenericGroup(openingDirectionalSetup, 'g-f1', 300, [
      { symbol: 'NVDA', side: 'LONG', role: 'DIRECTIONAL_CORE' },
      { symbol: 'AAPL', side: 'SHORT', role: 'COUNTER_HEDGE' },
    ])
    const resolved = resolveSetupGroupConflicts<ProposalLeg>([incumbentPair, ...orbBatches])
    expect(resolved.admitted.map((g) => g.groupKey)).toEqual(['g-f1', 'opening-range-breakout:MSFT:ORB_15M_LONG'])
    expect(resolved.abstained).toHaveLength(1)
    expect(resolved.abstained[0]?.groupKey).toBe('opening-range-breakout:AAPL:ORB_15M_LONG')
    expect(resolved.abstained[0]?.reason).toBe('OUTRANKED_BY_PRIORITY')

    // Equal-priority tie abstains both conflicting groups without splitting a required pair.
    const tiedOrb = { ...orbBatches[0]!, priority: 300 }
    const tied = resolveSetupGroupConflicts<ProposalLeg>([incumbentPair, tiedOrb])
    expect(tied.admitted).toEqual([])
    expect(tied.abstained.map((a) => a.reason)).toEqual(['CONFLICT_TIE_ABSTAIN', 'CONFLICT_TIE_ABSTAIN'])

    // Group/leg bounding never splits a required pair.
    const bounded = boundAdmittedSetupGroups<ProposalLeg>([incumbentPair, orbBatches[0]!], {
      maxAdmittedGroupsPerBatch: 2,
      maxAdmittedLegsPerBatch: 2,
    })
    expect(bounded.admitted.map((g) => g.groupKey)).toEqual(['g-f1'])
    expect(bounded.abstained[0]?.reason).toBe('BATCH_LEG_LIMIT')

    // Uninstall ORB simply compiles policy without it; incumbent remains intact.
    const uninstalled = compileServingPolicy([openingDirectionalSetup, openingPairSetup, rollingSetup], {
      requiredTags: XENON_ORDER_TAGS,
    })
    expect(Result.isFailure(lookupSetupByTag(uninstalled, OPENING_RANGE_TAGS.long))).toBe(true)
    expect(openingRangeBreakoutSetup.management).toBe(defaultExitAdviceManagementRule)
  })

  test('produces typed prepared Jev entry & exit requests, verifies fail-closed answers, freezes range (LONG/SHORT), and enforces mandatory close with unavailable model', () => {
    const readyAt = minuteIso(regularSession.openAt, 17, 1_000)
    const longBars = buildBars({ symbol: 'AAPL', openAt: regularSession.openAt, postRangeCloses: [101.25, 101.4] })
    const longRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: longBars,
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    if (longRes.kind !== 'PROPOSAL') throw new Error('Expected LONG PROPOSAL')
    const longFacts = longRes.proposals[0]!.facts
    const entryPresented = openingRangeBreakoutSetup.entry.present(longFacts)
    expect(Result.isSuccess(entryPresented)).toBe(true)
    if (Result.isFailure(entryPresented)) return
    const entryBuilt = entryPresented.success
    expect(isPreparedJevRequestObject(entryBuilt.request, entryBuilt.requestHash)).toBe(true)

    const entryChartKey = entryBuilt.state['chart']
    expect(typeof entryChartKey).toBe('string')
    expect(JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(entryChartKey as string)).toBe(true)
    const entryIssues: SingleStageJaggednessLintIssue[] = []
    lintSingleStageQuestions(
      OPENING_RANGE_ENTRY_QUESTIONS,
      { maxQuestions: 16, boxForbiddenDetail: 'no box', choiceCompanionNouls: ORB_ENTRY_CHOICE_COMPANION_NOULS },
      entryIssues,
    )
    checkSingleStageStateValue(entryBuilt.state, '$.state', entryIssues, new Set(), {
      path: '$.state.chart',
      value: entryChartKey as string,
    })
    expect(entryIssues).toEqual([])

    const approved = dispatchVerified(entryBuilt, makeEntryResponse(true))
    expect(openingRangeBreakoutSetup.entry.interpret(approved, longFacts).decision).toBe('APPROVE')
    // Optional hashes omitted still verify strictly via canonical request & authenticated response.
    const approvedWithoutHashes = dispatchVerified(entryBuilt, makeEntryResponse(true), { omitHashes: true })
    expect(openingRangeBreakoutEntryRule.interpret(approvedWithoutHashes, longFacts).decision).toBe('APPROVE')
    const vetoed = dispatchVerified(entryBuilt, makeEntryResponse(false))
    expect(openingRangeBreakoutSetup.entry.interpret(vetoed, longFacts).decision).toBe('ABSTAIN')

    // Forged response, mismatched responseHash, and tampered request fail closed.
    const forged: VerifiedAnswer<JevRequest, unknown> = {
      request: entryBuilt.request,
      requestHash: entryBuilt.requestHash,
      ...(approved.responseHash === undefined ? {} : { responseHash: approved.responseHash }),
      response: structuredClone(approved.response),
    }
    expect(openingRangeBreakoutEntryRule.interpret(forged, longFacts).reason).toBe('UNVERIFIED_ANSWER')

    const mismatchedResponseHash: VerifiedAnswer<JevRequest, unknown> = {
      ...approved,
      responseHash: '0'.repeat(64),
    }
    expect(openingRangeBreakoutEntryRule.interpret(mismatchedResponseHash, longFacts).reason).toBe('UNVERIFIED_ANSWER')

    const mismatchedRequestHash: VerifiedAnswer<JevRequest, unknown> = {
      ...approved,
      requestHash: 'f'.repeat(64),
    }
    expect(openingRangeBreakoutEntryRule.interpret(mismatchedRequestHash, longFacts).reason).toBe(
      'REQUEST_HASH_MISMATCH',
    )

    const tamperedRequest: VerifiedAnswer<JevRequest, unknown> = {
      ...approved,
      request: {
        ...entryBuilt.request,
        state: { ...(entryBuilt.request.state as Record<string, string>), direction: 'short_breakout' },
      },
    }
    expect(openingRangeBreakoutEntryRule.interpret(tamperedRequest, longFacts).reason).toBe('REQUEST_HASH_MISMATCH')

    // Frozen range resists late revision for LONG; outside holds; return inside emits Jev exit checkpoint.
    const lateOrRevision: OpeningRangeBar = {
      symbol: 'AAPL',
      eventAt: minuteIso(regularSession.openAt, 4),
      ingestedAt: minuteIso(regularSession.openAt, 20, 500),
      availableAt: minuteIso(regularSession.openAt, 20, 500),
      channel: 'updatedBars',
      final: true,
      open: 100.5,
      high: 105.0,
      low: 95.0,
      close: 104.5,
      volume: 20_000,
      sourceOffset: '1000',
    }
    const outsideAt = minuteIso(regularSession.openAt, 20, 1_000)
    const outside = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: longFacts.frozenRange,
      direction: 'LONG',
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      maximumHoldExitAt: longFacts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: outsideAt,
      calendar: regularCalendar,
      bars: buildBars({
        symbol: 'AAPL',
        openAt: regularSession.openAt,
        postRangeCloses: [101.25, 101.4, 101.6, 101.7, 101.8],
        overrides: [lateOrRevision],
      }),
      quote: freshQuote('AAPL', outsideAt, 101.79, 101.81),
    })
    expect(outside.kind).toBe('HOLD_OUTSIDE_RANGE')

    const insideAt = minuteIso(regularSession.openAt, 21, 1_000)
    const insideLong = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: longFacts.frozenRange,
      direction: 'LONG',
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      stopPriceMicros: longFacts.bracketMicros.stopPriceMicros.toString(),
      stopDistanceBps: longFacts.bracketMicros.stopDistanceBps,
      maximumHoldExitAt: longFacts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: insideAt,
      calendar: regularCalendar,
      bars: buildBars({
        symbol: 'AAPL',
        openAt: regularSession.openAt,
        postRangeCloses: [101.25, 101.4, 101.6, 101.7, 101.5, 100.6],
        overrides: [lateOrRevision],
      }),
      quote: freshQuote('AAPL', insideAt, 100.59, 100.61),
    })
    expect(insideLong.kind).toBe('CHECKPOINT')
    if (insideLong.kind !== 'CHECKPOINT') return
    expect(insideLong.facts.frozenRange.high).toBe(101.0)
    expect(insideLong.facts.frozenRange.low).toBe(100.0)

    const exitPresented = openingRangeBreakoutSetup.exit.present(insideLong.facts)
    expect(Result.isSuccess(exitPresented)).toBe(true)
    if (Result.isFailure(exitPresented)) return
    const exitBuilt = exitPresented.success
    expect(isPreparedJevRequestObject(exitBuilt.request, exitBuilt.requestHash)).toBe(true)

    const exitChartKey = exitBuilt.state['chart']
    expect(typeof exitChartKey).toBe('string')
    expect(JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(exitChartKey as string)).toBe(true)
    const exitIssues: SingleStageJaggednessLintIssue[] = []
    lintSingleStageQuestions(
      OPENING_RANGE_EXIT_QUESTIONS,
      { maxQuestions: 16, boxForbiddenDetail: 'no box', choiceCompanionNouls: ORB_EXIT_CHOICE_COMPANION_NOULS },
      exitIssues,
    )
    checkSingleStageStateValue(exitBuilt.state, '$.state', exitIssues, new Set(), {
      path: '$.state.chart',
      value: exitChartKey as string,
    })
    expect(exitIssues).toEqual([])
    expect(Result.isSuccess(validateSetupExitAdviceRequest(exitBuilt.request, 'AAPL'))).toBe(true)
    expect(
      openingRangeBreakoutSetup.exit.interpret(dispatchVerified(exitBuilt, makeExitResponse(true)), insideLong.facts)
        .decision,
    ).toBe('EXIT')
    expect(
      openingRangeBreakoutSetup.exit.interpret(dispatchVerified(exitBuilt, makeExitResponse(false)), insideLong.facts)
        .decision,
    ).toBe('HOLD')

    // SHORT frozen-range checkpoint + return inside range.
    const shortRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('NVDA'),
      buildInput({
        observedAt: readyAt,
        bars: buildBars({ symbol: 'NVDA', openAt: regularSession.openAt, postRangeCloses: [99.8, 99.6] }),
        latestQuotes: { NVDA: freshQuote('NVDA', readyAt, 99.59, 99.61) },
      }),
    )
    if (shortRes.kind !== 'PROPOSAL') throw new Error('Expected SHORT PROPOSAL')
    const shortFacts = shortRes.proposals[0]!.facts
    const insideShort = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: shortFacts.frozenRange,
      direction: 'SHORT',
      openedAt: readyAt,
      fillPriceMicros: '99590000',
      maximumHoldExitAt: shortFacts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: insideAt,
      calendar: regularCalendar,
      bars: buildBars({
        symbol: 'NVDA',
        openAt: regularSession.openAt,
        postRangeCloses: [99.8, 99.6, 99.5, 99.4, 99.6, 100.4],
      }),
      quote: freshQuote('NVDA', insideAt, 100.39, 100.41),
    })
    expect(insideShort.kind).toBe('CHECKPOINT')
    if (insideShort.kind !== 'CHECKPOINT') return
    expect(insideShort.facts.frozenRange.low).toBe(100.0)

    // Mandatory close with an unavailable model: unverified/failed exit answer fails closed to HOLD,
    // while Bayn's shared protective stops (LONG & SHORT) and deadlines remain completely independent.
    const unavailableExit = openingRangeBreakoutExitRule.interpret(
      { request: exitBuilt.request, response: null },
      insideLong.facts,
    )
    expect(unavailableExit.decision).toBe('HOLD')
    expect(unavailableExit.reason).toBe('UNVERIFIED_ANSWER')

    expect(
      jevProtectiveStopCrossed(longFacts.bracketMicros.stopPriceMicros - 1n, {
        stopPriceMicros: longFacts.bracketMicros.stopPriceMicros.toString(),
      }),
    ).toBe(true)
    expect(
      jevProtectiveStopCrossed(shortFacts.bracketMicros.stopPriceMicros + 1n, {
        stopPriceMicros: shortFacts.bracketMicros.stopPriceMicros.toString(),
        positionSide: 'SHORT',
      }),
    ).toBe(true)
    expect(jevMaximumHoldDueAt(readyAt, defaultOpeningRangeBreakoutParameters.maximumHoldingMinutes)).toBe(
      longFacts.maximumHoldExitAt,
    )
    const lateEntryAt = minuteIso(earlyCloseSession.closeAt, -20)
    expect(Date.parse(longFacts.sessionFlattenAt)).toBe(Date.parse(minuteIso(regularSession.closeAt, -5)))
    expect(
      Date.parse(jevMaximumHoldDueAt(lateEntryAt, defaultOpeningRangeBreakoutParameters.maximumHoldingMinutes)),
    ).toBeGreaterThan(Date.parse(minuteIso(earlyCloseSession.closeAt, -5)))
  })

  test('validates distinct promotion, isolated account activation, wrong-generation rejection, stop/drain/retire, historical build provenance, and import boundary', async () => {
    // 1. Economic promotion criteria stay separate from technical installation.
    expect(activeStrategyName).toBe('jev')
    expect(openingRangeBreakoutRegistration.servingStatus).toBe('RESEARCH_ONLY')
    expect(openingRangeBreakoutRegistration.grantsLiveCapitalAuthority).toBe(false)
    expect(openingRangeBreakoutRegistration.environment).toBe('PAPER')
    expect(openingRangeBreakoutRegistration.requiredAuthority).toBe('QUALIFIED_PAPER')
    expect(openingRangeBreakoutRegistration.requiredAcceptanceVersion).toBe(JevAcceptanceVersion.Current)
    expect(openingRangeBreakoutRegistration.operationalReliabilityPolicy).toBe(operationalReliabilityPolicy)
    expect(operationalReliabilityPolicy.numerator / operationalReliabilityPolicy.denominator).toBe(0.999)
    expect(operationalReliabilityPolicy.maximumSafetyViolations).toBe(0)
    expect(Result.isSuccess(jevAcceptanceProtocolHash(JevAcceptanceVersion.Current))).toBe(true)

    const sourceRevision = '537e0c417328ab28639789fc744152eb11ea8768'
    const imageRepository = 'registry.example.test/lab/bayn'
    const imageDigest = `sha256:${sha256('orb-test-image')}`
    const parameterSchemaVersion = 'bayn.orb.v1'
    const strategyProtocolHash = Result.getOrThrow(
      makeStrategyProtocolHashResult({
        name: openingRangeBreakoutSetup.ref.setupId,
        behaviorHash: openingRangeBreakoutSetup.ref.behaviorHash,
        parameterHash: openingRangeBreakoutSetup.ref.parameterHash,
        parameterSchemaVersion,
      }),
    )
    const activation = { sourceRevision, imageRepository, imageDigest }
    const strategy = {
      name: openingRangeBreakoutSetup.ref.setupId,
      behaviorHash: openingRangeBreakoutSetup.ref.behaviorHash,
      parameterHash: openingRangeBreakoutSetup.ref.parameterHash,
      parameterSchemaVersion,
      protocolHash: strategyProtocolHash,
    }

    // Qualified fixture activation request requires separate qualification evidence.
    const qualifiedRequest = Result.getOrThrow(
      makeCapitalActivationRequest({
        schemaVersion: 'bayn.paper-activation-request.v1',
        qualification: {
          runId: sha256('orb-qual-run'),
          lockId: sha256('orb-qual-lock'),
          resultHash: sha256('orb-qual-result'),
          ...activation,
        },
        activation,
        strategy,
        limits: { maxOpenOrders: 0, maxPositions: 0 },
        cutoffAt: '2026-10-15T13:00:00.000Z',
        expiresAt: '2026-10-16T13:00:00.000Z',
      }),
    )
    expect(Result.isSuccess(decodeCapitalActivationRequestResult(qualifiedRequest))).toBe(true)
    expect(capitalActivationRequiresQualificationEvidence(qualifiedRequest)).toBe(true)

    // 2. Isolated paper account lifecycle via real capital-grant-algebra & authority validators.
    const brokerIdentity = Result.getOrThrow(
      makeBrokerIdentity({
        schemaVersion: 'bayn.broker-identity.v2',
        provider: BrokerProvider.Alpaca,
        environment: BrokerEnvironment.Sandbox,
        accountId: 'orb-isolated-paper-acct',
      }),
    )
    const riskPolicyHash = sha256('orb-isolated-risk-policy')
    const planHash = Result.getOrThrow(
      makeResearchCapitalPlanHash({
        schemaVersion: 'bayn.research-execution-plan.v1',
        activation,
        strategy,
        broker: {
          environment: BrokerEnvironment.Sandbox,
          accountId: brokerIdentity.accountId,
          identityHash: brokerIdentity.identityHash,
        },
        riskPolicyHash,
        limits: { maxOpenOrders: 0, maxPositions: 0 },
      }),
    )
    const researchRequest = Result.getOrThrow(
      makeResearchCapitalActivationRequest({
        schemaVersion: 'bayn.research-execution-mandate.v1',
        grant: { _tag: 'Research', planHash },
        activation,
        strategy,
        broker: {
          environment: BrokerEnvironment.Sandbox,
          accountId: brokerIdentity.accountId,
          identityHash: brokerIdentity.identityHash,
        },
        riskPolicyHash,
        limits: { maxOpenOrders: 0, maxPositions: 0 },
      }),
    )
    expect(Result.isSuccess(decodeCapitalActivationRequestResult(researchRequest))).toBe(true)

    const g0ObserveHash = sha256('orb-generation-g0-observe')
    const initDecision = Result.getOrThrow(
      decideObserveGeneration({ generationHash: g0ObserveHash, maximum: Authority.Observe }, undefined),
    )
    expect(initDecision._tag).toBe('InitializeObserveGeneration')

    const observeStateG0: AuthorityState = {
      schemaVersion: legacyAuthorityStateSchemaVersion,
      generationHash: g0ObserveHash,
      maximum: Authority.Observe,
      effective: Authority.Observe,
      kill: KillState.Clear,
      version: 1,
      updatedAt: '2026-10-15T13:20:00.000Z',
    }
    expect(Result.isSuccess(validateCapitalGrantSourceAuthority(observeStateG0))).toBe(true)
    expect(
      Result.isSuccess(
        validateCapitalGrantPrepareGeneration(observeStateG0, { configuredGenerationHash: g0ObserveHash }),
      ),
    ).toBe(true)
    expect(
      validateCapitalGrantPrepareGeneration(observeStateG0, { configuredGenerationHash: sha256('wrong-gen') }),
    ).toEqual(
      Result.fail({
        _tag: 'CapitalGrantPrepareGenerationMismatch',
        currentGenerationHash: g0ObserveHash,
        configuredGenerationHash: sha256('wrong-gen'),
      }),
    )

    const reconciliation = Result.getOrThrow(
      validateLatestExactReconciliation(
        {
          reconciliationId: sha256('orb-recon-1'),
          accountId: brokerIdentity.accountId,
          contentHash: sha256('orb-recon-content-1'),
          status: ReconciliationStatus.Exact,
          reconciledAt: new Date('2026-10-15T13:25:00.000Z'),
        },
        brokerIdentity.accountId,
      ),
    )
    expect(
      Result.isSuccess(validateMutationCoverage({ unresolvedCount: 0, latestMutationAt: null }, reconciliation)),
    ).toBe(true)

    const proof = researchCapitalGrantProof(researchRequest, activation)
    expect(
      Result.isSuccess(
        validateResearchCapitalGrantProof({
          proof,
          sourceGenerationHash: g0ObserveHash,
          accountId: brokerIdentity.accountId,
          brokerIdentityHash: brokerIdentity.identityHash,
          build: {
            sourceRevision,
            imageRepository,
            imageDigest,
            strategyBehaviorHash: openingRangeBreakoutSetup.ref.behaviorHash,
            strategyParameterHash: openingRangeBreakoutSetup.ref.parameterHash,
          },
        }),
      ),
    ).toBe(true)

    const derived = Result.getOrThrow(
      deriveResearchCapitalGrantGeneration({ current: observeStateG0, proof, reconciliation }),
    )
    expect(
      Result.isSuccess(researchCapitalGenerationIsBoundToRequest(researchRequest, g0ObserveHash, derived.generation)),
    ).toBe(true)
    const g1ExecHash = derived.generation.generationHash
    const activateDecision = Result.getOrThrow(
      decideCapitalGrantActivation(observeStateG0, { configuredGenerationHash: g1ExecHash }),
    )
    expect(activateDecision._tag).toBe('ActivateCapitalGrantGeneration')

    const execStateG1: AuthorityState = {
      schemaVersion: legacyAuthorityStateSchemaVersion,
      generationHash: g1ExecHash,
      maximum: Authority.Execution,
      effective: Authority.Execution,
      kill: KillState.Clear,
      version: 2,
      updatedAt: '2026-10-15T13:26:00.000Z',
    }

    // 3. Reject wrong generation & forbid two active versions on the same account.
    const wrongGenHash = sha256('orb-wrong-generation')
    const wrongActivate = decideCapitalGrantActivation(execStateG1, { configuredGenerationHash: wrongGenHash })
    expect(Result.isFailure(wrongActivate)).toBe(true)
    if (Result.isFailure(wrongActivate)) {
      expect(wrongActivate.failure._tag).toBe('DurableCapitalGrantGenerationMismatch')
    }

    const grant = Result.getOrThrow(
      makeCapitalGrantRecord({
        schemaVersion: 'bayn.capital-grant.v2',
        brokerIdentity,
        authorityGenerationHash: g1ExecHash,
        strategy: {
          name: strategy.name,
          behaviorHash: strategy.behaviorHash,
          parameterHash: strategy.parameterHash,
          parameterSchemaVersion: strategy.parameterSchemaVersion,
        },
        limits: {
          maxGrossNotionalMicros: '25000000000',
          maxOrderNotionalMicros: '10000000000',
          maxPositionNotionalMicros: '10000000000',
          maxDailyLossMicros: '500000000',
          maxOpenOrders: 4,
        },
        validFrom: '2026-10-15T13:00:00.000Z',
        validUntil: '2026-10-16T00:00:00.000Z',
        issuedAt: '2026-10-15T12:55:00.000Z',
        issuedBy: 'isolated-paper-test',
      }),
    )

    const executionAuthority = Result.getOrThrow(
      makeExecutionAuthority({
        brokerIdentity,
        brokerAccess: BrokerAccess.Mutation,
        capitalAuthority: grantedCapitalAuthority(grant),
        strategy: grant.strategy,
        observedAt: '2026-10-15T13:47:01.000Z',
      }),
    )
    expect(executionAuthority.brokerAccess).toBe(BrokerAccess.Mutation)
    if (executionAuthority.brokerAccess !== BrokerAccess.Mutation) return

    const wrongAuthGen = makeExecutionAuthority({
      brokerIdentity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: { ...grantedCapitalAuthority(grant), authorityGenerationHash: wrongGenHash },
      strategy: grant.strategy,
      observedAt: '2026-10-15T13:47:01.000Z',
    })
    expect(Result.isFailure(wrongAuthGen) && wrongAuthGen.failure._tag).toBe(
      'PersistedGrantAuthorityGenerationMismatch',
    )

    const altered = createOpeningRangeBreakoutSetup({ protectiveStopBps: 75 })
    const wrongStrategy = makeExecutionAuthority({
      brokerIdentity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(grant),
      strategy: {
        name: altered.ref.setupId,
        behaviorHash: altered.ref.behaviorHash,
        parameterHash: altered.ref.parameterHash,
        parameterSchemaVersion,
      },
      observedAt: '2026-10-15T13:47:01.000Z',
    })
    expect(Result.isFailure(wrongStrategy) && wrongStrategy.failure._tag).toBe('PersistedGrantStrategyMismatch')

    const wrongIntent: Intent = {
      schemaVersion: executionIntentSchemaVersion,
      authorityGenerationHash: wrongGenHash,
      intentId: sha256('orb-intent-wrong'),
      strategyName: strategy.name,
      cycleId: sha256('orb-cycle-1'),
      decisionHash: sha256('orb-decision-1'),
      policyHash: riskPolicyHash,
      accountId: brokerIdentity.accountId,
      clientOrderId: 'orb-client-1',
      symbol: 'AAPL',
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: '10000000000',
      limitPriceMicros: '101410000',
      notionalLimitMicros: '1014100000',
      state: IntentState.Planned,
      createdAt: '2026-10-15T13:47:01.000Z',
    }
    const intentCheck = validateIntentAuthorityBinding(executionAuthority, wrongIntent)
    expect(Result.isFailure(intentCheck) && intentCheck.failure._tag).toBe('IntentAuthorityGenerationMismatch')

    // 4. Stop entries -> Drain under opening terms -> Retire.
    const sameGenConflict = decideObserveGeneration(
      { generationHash: g1ExecHash, maximum: Authority.Observe },
      execStateG1,
    )
    expect(Result.isFailure(sameGenConflict) && sameGenConflict.failure._tag).toBe('AuthorityMaximumConflict')

    const g2DrainHash = sha256('orb-generation-g2-drain')
    const stopEntries = Result.getOrThrow(
      decideObserveGeneration({ generationHash: g2DrainHash, maximum: Authority.Observe }, execStateG1),
    )
    expect(stopEntries._tag).toBe('RotateObserveGeneration')

    const revoked = makeExecutionAuthority({
      brokerIdentity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(grant, {
        schemaVersion: 'bayn.capital-grant-revocation.v2',
        revokedAt: '2026-10-15T14:00:00.000Z',
        revokedBy: 'operator',
        reason: 'Stop new entries and drain under opening terms',
      }),
      strategy: grant.strategy,
      observedAt: '2026-10-15T14:00:01.000Z',
    })
    expect(Result.isFailure(revoked) && revoked.failure._tag).toBe('PersistedGrantRevoked')

    // Retire registration; incumbent stays intact and historical signed records still verify on pinned build.
    const retiredPolicy = compileServingPolicy([openingDirectionalSetup, openingPairSetup, rollingSetup], {
      requiredTags: XENON_ORDER_TAGS,
    })
    expect(Result.isFailure(lookupSetupById(retiredPolicy, openingRangeBreakoutSetup.ref.setupId))).toBe(true)
    expect(Result.isFailure(lookupSetupByTag(retiredPolicy, OPENING_RANGE_TAGS.long))).toBe(true)
    expect(Result.isSuccess(decodeCapitalGrantRecord(grant))).toBe(true)
    expect(
      Result.isSuccess(validateResearchCapitalGrantGenerationReplay(derived.generation, proof, g0ObserveHash)),
    ).toBe(true)

    const metadata: EmbeddedBuildMetadata = {
      sourceRevision,
      imageRepository,
      strategyBehaviorHash: openingRangeBreakoutSetup.ref.behaviorHash,
      strategyParameterHash: openingRangeBreakoutSetup.ref.parameterHash,
    }
    await Effect.runPromise(verifyBehaviorHash(metadata, openingRangeBreakoutSetup.ref.behaviorHash))
    await Effect.runPromise(verifyParameterHash(metadata, openingRangeBreakoutSetup.ref.parameterHash))

    const exit = await Effect.runPromiseExit(verifyParameterHash(metadata, altered.ref.parameterHash))
    expect(Exit.isFailure(exit)).toBe(true)

    // 5. Enforce import boundary on production ORB modules (no runtime/storage/broker internals or forged Jev).
    const setupDir = resolve(import.meta.dir)
    const prodFiles = readdirSync(setupDir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    const forbidden = [
      /\bauthenticateJevResponse\b/,
      /from\s+['"][^'"]*\/db\//,
      /from\s+['"][^'"]*\/restate\//,
      /from\s+['"][^'"]*\/broker\//,
      /from\s+['"][^'"]*\/ledger(?:-plan)?\//,
      /from\s+['"][^'"]*\/observe-composition\//,
      /from\s+['"][^'"]*\/cycle\//,
      /from\s+['"][^'"]*\/execution\/(?:mutations|intents)/,
      /from\s+['"][^'"]*\/risk\//,
      /from\s+['"][^'"]*\/client['"]/,
    ]
    const violations: string[] = []
    for (const file of prodFiles) {
      const source = readFileSync(join(setupDir, file), 'utf8')
      for (const pattern of forbidden) {
        if (pattern.test(source)) violations.push(`${file} matched ${pattern}`)
      }
    }
    expect(violations).toEqual([])
  })

  test('wires deterministic chart PNG, VWAP, order-flow, RVOL, and frozen-range evidence into ENTRY and MANAGE Jev requests with clean fallback when bars are missing', () => {
    const readyAt = minuteIso(regularSession.openAt, 17, 1_000)
    const longBars = buildBars({ symbol: 'AAPL', openAt: regularSession.openAt, postRangeCloses: [101.25, 101.4] })
    const longQuote: OpeningRangeQuote = {
      symbol: 'AAPL',
      eventAt: utcInstantFromEpochMillis(Date.parse(readyAt) - 500),
      ingestedAt: utcInstantFromEpochMillis(Date.parse(readyAt) - 400),
      bidPrice: 101.39,
      askPrice: 101.41,
      bidSize: 1000,
      askSize: 200,
    }
    const longRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: longBars,
        latestQuotes: { AAPL: longQuote },
      }),
    )
    expect(longRes.kind).toBe('PROPOSAL')
    if (longRes.kind !== 'PROPOSAL') return
    const longFacts = longRes.proposals[0]!.facts

    // 1. Concrete numeric/structured evidence on ENTRY facts.
    expect(longFacts.chartBars).toHaveLength(17)
    expect(longFacts.visibleSessionVwap).toHaveLength(17)
    expect(longFacts.vwapEvidence?.sessionVwap).not.toBeNull()
    expect(longFacts.vwapEvidence?.priceVsVwapBps).toBeGreaterThan(0)
    expect(longFacts.vwapEvidence?.side).toBe('ABOVE_VWAP')
    expect(longFacts.vwapEvidence?.posture).toBe('FAVORABLE')
    expect(longFacts.orderFlowEvidence?.availability).toBe('UNAVAILABLE')
    expect(longFacts.orderFlowEvidence?.tradeSideFlowAvailability).toBe('UNAVAILABLE')
    expect(longFacts.orderFlowEvidence?.candleCloseLocationRatio).toBe(0)
    expect(longFacts.orderFlowEvidence?.candleCloseLocationPosture).toBe('BALANCED')
    expect(longFacts.orderFlowEvidence?.quoteDepthAvailability).toBe('AVAILABLE')
    expect(longFacts.orderFlowEvidence?.quoteDepthBalance).toBe('FAVORABLE_HEAVY')
    expect('buyVolume' in (longFacts.orderFlowEvidence ?? {})).toBe(false)
    expect('sellVolume' in (longFacts.orderFlowEvidence ?? {})).toBe(false)
    expect('netVolumeDelta' in (longFacts.orderFlowEvidence ?? {})).toBe(false)
    expect(longFacts.rvolEvidence?.relativeVolumeRatio).toBe(1.5)
    expect(longFacts.rvolEvidence?.rvolTier).toBe('ELEVATED')
    expect(longFacts.rvolEvidence?.volumeRatioBucket).toBe('ELEVATED')

    // 2. ENTRY Jev request attaches a verified 4-bit indexed PNG chart and structured semantic blocks.
    const entryBuilt = Result.getOrThrow(openingRangeBreakoutSetup.entry.present(longFacts))
    const entryBuiltRepeat = Result.getOrThrow(openingRangeBreakoutSetup.entry.present(longFacts))
    expect(entryBuiltRepeat.requestHash).toBe(entryBuilt.requestHash)
    expect(entryBuiltRepeat.body).toBe(entryBuilt.body)

    const entryChartKey = entryBuilt.state['chart'] as string
    expect(JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(entryChartKey)).toBe(true)
    expect(entryBuilt.request.assets).toBeDefined()
    const entryAsset = entryBuilt.request.assets?.[entryChartKey]
    expect(entryAsset?.type).toBe('image')
    expect(entryAsset?.format).toBe('png')
    const entryPngBytes = Buffer.from(entryAsset!.data_base64, 'base64')
    expect(sha256(entryPngBytes)).toBe(entryChartKey.slice('bayn_chart_image_'.length))
    const entryPngInfo = Result.getOrThrow(inspectIndexedPng(entryPngBytes))
    expect(entryPngInfo.width).toBe(640)
    expect(entryPngInfo.height).toBe(384)
    expect(entryPngInfo.bitDepth).toBe(4)
    expect(entryPngInfo.colorType).toBe(3)
    expect(Result.isSuccess(Schema.decodeUnknownResult(SingleStageChartLegendSchema)(entryBuilt.state['legend']))).toBe(
      true,
    )

    expect(entryBuilt.state['opening_range']).toEqual(
      expect.objectContaining({
        range_state: 'frozen_opening_range',
        boundary_side: 'above_opening_range_high',
        range_width_band: 'normal',
        breakout_distance_band: 'extended_breakout',
      }),
    )
    expect(entryBuilt.state['vwap']).toEqual(
      expect.objectContaining({
        side: 'above_vwap',
        posture: 'favorable_vwap',
      }),
    )
    expect(entryBuilt.state['order_flow']).toEqual(
      expect.objectContaining({
        availability: 'UNAVAILABLE',
        trade_side_imbalance: 'UNAVAILABLE',
        candle_close_location_proxy: 'balanced',
        quote_depth_availability: 'available',
        quote_depth_balance: 'favorable_heavy',
        spread_condition: 'tight_spread',
      }),
    )
    expect('bar_imbalance' in (entryBuilt.state['order_flow'] as Record<string, unknown>)).toBe(false)
    expect(entryBuilt.state['rvol']).toEqual({
      tier: 'elevated',
      volume_bucket: 'elevated_volume',
    })

    // Cold JSON round-trip through workflow.decodeEntryFacts reproduces exact requestHash & PNG bytes.
    const proposalEval = openingRangeBreakoutSetup.workflow!.propose({
      sessionDate: REGULAR_DATE,
      observedAt: readyAt,
      rangeStartAt: regularSession.openAt,
      rangeEndAt: minuteIso(regularSession.openAt, 17),
      decisionDelaySeconds: 1,
      calendar: regularCalendar,
      bars: longBars,
      latestQuotes: { AAPL: longQuote },
      candidateSymbols: ['AAPL'],
      excludedSymbols: new Set(),
      occupiedSymbols: [],
      shortEligibleSymbols: ['AAPL'],
      maxConcurrentPositions: 4,
      availableBuyingPowerMicros: '50000000000',
      minimumOrderNotionalMicros: '1000000000',
      equityMicros: '40000000000',
      sessionClosedRoundTrips: [],
      sessionIncompleteSymbols: [],
    })
    const proposedLeg = proposalEval.batches[0]?.legs[0]
    expect(proposedLeg).toBeDefined()
    const coldDecodedEntryFacts = Result.getOrThrow(
      openingRangeBreakoutSetup.workflow!.decodeEntryFacts(JSON.parse(JSON.stringify(proposedLeg!.entryFacts))),
    )
    const coldEntryPresented = Result.getOrThrow(
      openingRangeBreakoutSetup.workflow!.presentEntry(coldDecodedEntryFacts),
    )
    expect(coldEntryPresented.requestHash).toBe(entryBuilt.requestHash)
    expect(coldEntryPresented.request.assets?.[entryChartKey]?.data_base64).toBe(entryAsset!.data_base64)

    // 3. MANAGE checkpoint produces concrete evidence + real PNG chart + passes v2 exit-advice contract.
    const insideAt = minuteIso(regularSession.openAt, 21, 1_000)
    const reentryBars = buildBars({
      symbol: 'AAPL',
      openAt: regularSession.openAt,
      postRangeCloses: [101.25, 101.4, 101.6, 101.7, 101.5, 100.4],
    })
    const reentryCheckpoint = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: longFacts.frozenRange,
      direction: 'LONG',
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      stopPriceMicros: longFacts.bracketMicros.stopPriceMicros.toString(),
      stopDistanceBps: longFacts.bracketMicros.stopDistanceBps,
      maximumHoldExitAt: longFacts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: insideAt,
      calendar: regularCalendar,
      bars: reentryBars,
      quote: freshQuote('AAPL', insideAt, 100.39, 100.41),
    })
    expect(reentryCheckpoint.kind).toBe('CHECKPOINT')
    if (reentryCheckpoint.kind !== 'CHECKPOINT') return
    const manageFacts = reentryCheckpoint.facts
    expect(manageFacts.chartBars).toHaveLength(21)
    expect(manageFacts.vwapEvidence?.sessionVwap).not.toBeNull()
    expect(manageFacts.vwapEvidence?.priceVsVwapBps).not.toBeNull()
    expect(manageFacts.orderFlowEvidence?.availability).toBe('UNAVAILABLE')
    expect(manageFacts.orderFlowEvidence?.tradeSideFlowAvailability).toBe('UNAVAILABLE')
    expect(manageFacts.orderFlowEvidence?.quoteDepthAvailability).toBe('AVAILABLE')
    expect(manageFacts.rvolEvidence?.relativeVolumeRatio).toBe(1.5)
    expect(manageFacts.rvolEvidence?.rvolTier).toBe('ELEVATED')
    expect(manageFacts.rangeWidthBps).toBeGreaterThan(0)
    expect(manageFacts.reentryPenetrationBps).toBeGreaterThan(0)

    const manageBuilt = Result.getOrThrow(openingRangeBreakoutSetup.exit.present(manageFacts))
    const manageChartKey = manageBuilt.state['chart'] as string
    expect(JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(manageChartKey)).toBe(true)
    expect(manageBuilt.state['schemaVersion']).toBe(JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION)
    const manageAsset = manageBuilt.request.assets?.[manageChartKey]
    expect(manageAsset?.type).toBe('image')
    expect(manageAsset?.format).toBe('png')
    const managePngBytes = Buffer.from(manageAsset!.data_base64, 'base64')
    expect(sha256(managePngBytes)).toBe(manageChartKey.slice('bayn_chart_image_'.length))
    const managePngInfo = Result.getOrThrow(inspectIndexedPng(managePngBytes))
    expect(managePngInfo.width).toBe(640)
    expect(managePngInfo.height).toBe(384)
    expect(Result.isSuccess(validateSetupExitAdviceRequest(manageBuilt.request, 'AAPL'))).toBe(true)
    expect(manageBuilt.state['vwap']).toEqual(
      expect.objectContaining({ side: expect.not.stringMatching(/^UNAVAILABLE$/) }),
    )
    expect(manageBuilt.state['order_flow']).toEqual(
      expect.objectContaining({
        availability: 'UNAVAILABLE',
        trade_side_imbalance: 'UNAVAILABLE',
        quote_depth_availability: 'available',
      }),
    )
    expect(manageBuilt.state['rvol']).toEqual({ tier: 'elevated', volume_bucket: 'elevated_volume' })

    // Cold JSON round-trip through workflow.decodeManagementFacts reproduces exact requestHash & PNG bytes.
    const coldDecodedManageFacts = Result.getOrThrow(
      openingRangeBreakoutSetup.workflow!.decodeManagementFacts(JSON.parse(JSON.stringify(manageFacts))),
    )
    const coldManagePresented = Result.getOrThrow(
      openingRangeBreakoutSetup.workflow!.presentManagementExit(coldDecodedManageFacts),
    )
    expect(coldManagePresented.requestHash).toBe(manageBuilt.requestHash)
    expect(coldManagePresented.request.assets?.[manageChartKey]?.data_base64).toBe(manageAsset!.data_base64)

    // 4. Late-session (>120m) breakout cleanly truncates chart window to 120 bars while keeping cumulative session VWAP.
    const lateSessionCloses = [...Array.from({ length: 133 }, () => 100.5), 101.25, 101.4]
    const lateAt = minuteIso(regularSession.openAt, 150, 1_000)
    const lateRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: lateAt,
        bars: buildBars({ symbol: 'AAPL', openAt: regularSession.openAt, postRangeCloses: lateSessionCloses }),
        latestQuotes: { AAPL: freshQuote('AAPL', lateAt, 101.39, 101.41) },
      }),
    )
    expect(lateRes.kind).toBe('PROPOSAL')
    if (lateRes.kind === 'PROPOSAL') {
      expect(lateRes.proposals[0]!.facts.chartBars).toHaveLength(120)
      expect(lateRes.proposals[0]!.facts.visibleSessionVwap).toHaveLength(120)
      const lateBuilt = Result.getOrThrow(openingRangeBreakoutSetup.entry.present(lateRes.proposals[0]!.facts))
      expect(JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(lateBuilt.state['chart'] as string)).toBe(true)
    }

    // 5. Missing/empty bars cleanly fall back to 'UNAVAILABLE' (no assets, no legend, zero jaggedness lint issues).
    const {
      chartBars: _entryChartBars,
      visibleSessionVwap: _entryVisibleVwap,
      vwapEvidence: _entryVwapEvidence,
      orderFlowEvidence: _entryOrderFlowEvidence,
      rvolEvidence: _entryRvolEvidence,
      ...baseEntryFacts
    } = longFacts
    const emptyBarsEntryFacts: OpeningRangeEntryFacts = {
      ...baseEntryFacts,
      chartBars: [],
    }
    const fallbackEntryBuilt = Result.getOrThrow(openingRangeBreakoutSetup.entry.present(emptyBarsEntryFacts))
    expect(fallbackEntryBuilt.state['chart']).toBe('UNAVAILABLE')
    expect('legend' in fallbackEntryBuilt.state).toBe(false)
    expect(fallbackEntryBuilt.request.assets).toBeUndefined()
    expect(fallbackEntryBuilt.state['vwap']).toEqual({
      side: 'UNAVAILABLE',
      posture: 'UNAVAILABLE',
      distance_band: 'UNAVAILABLE',
    })
    expect(fallbackEntryBuilt.state['order_flow']).toEqual(
      expect.objectContaining({
        availability: 'UNAVAILABLE',
        trade_side_imbalance: 'UNAVAILABLE',
        candle_close_location_proxy: 'UNAVAILABLE',
        recent_bar_path: 'UNAVAILABLE',
        quote_depth_availability: 'UNAVAILABLE',
        quote_depth_balance: 'UNAVAILABLE',
      }),
    )
    expect(fallbackEntryBuilt.state['rvol']).toEqual(expect.objectContaining({ tier: 'UNAVAILABLE' }))
    const fallbackEntryIssues: SingleStageJaggednessLintIssue[] = []
    checkSingleStageStateValue(fallbackEntryBuilt.state, '$.state', fallbackEntryIssues, new Set())
    expect(fallbackEntryIssues).toEqual([])
    expect(presentOpeningRangeEntryFacts(emptyBarsEntryFacts)['chart']).toBe('UNAVAILABLE')

    const {
      chartBars: _manageChartBars,
      visibleSessionVwap: _manageVisibleVwap,
      vwapEvidence: _manageVwapEvidence,
      orderFlowEvidence: _manageOrderFlowEvidence,
      rvolEvidence: _manageRvolEvidence,
      ...baseManageFacts
    } = manageFacts
    const emptyBarsManageFacts: OpeningRangeManagementFacts = {
      ...baseManageFacts,
      chartBars: [],
    }
    const fallbackManageBuilt = Result.getOrThrow(openingRangeBreakoutSetup.exit.present(emptyBarsManageFacts))
    expect(fallbackManageBuilt.state['chart']).toBe('UNAVAILABLE')
    expect('legend' in fallbackManageBuilt.state).toBe(false)
    expect(fallbackManageBuilt.request.assets).toBeUndefined()
    expect(Result.isSuccess(validateSetupExitAdviceRequest(fallbackManageBuilt.request, 'AAPL'))).toBe(true)
    const fallbackManageIssues: SingleStageJaggednessLintIssue[] = []
    checkSingleStageStateValue(fallbackManageBuilt.state, '$.state', fallbackManageIssues, new Set())
    expect(fallbackManageIssues).toEqual([])
    expect(presentOpeningRangeManagementFacts(emptyBarsManageFacts)['chart']).toBe('UNAVAILABLE')

    // Also prove SHORT breakout polarity on VWAP, order-flow, RVOL, and chart PNG.
    const shortQuote: OpeningRangeQuote = {
      symbol: 'NVDA',
      eventAt: utcInstantFromEpochMillis(Date.parse(readyAt) - 500),
      ingestedAt: utcInstantFromEpochMillis(Date.parse(readyAt) - 400),
      bidPrice: 99.59,
      askPrice: 99.61,
      bidSize: 200,
      askSize: 1000,
    }
    const shortRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('NVDA'),
      buildInput({
        observedAt: readyAt,
        bars: buildBars({ symbol: 'NVDA', openAt: regularSession.openAt, postRangeCloses: [99.8, 99.6] }),
        latestQuotes: { NVDA: shortQuote },
      }),
    )
    expect(shortRes.kind).toBe('PROPOSAL')
    if (shortRes.kind === 'PROPOSAL') {
      const shortFacts = shortRes.proposals[0]!.facts
      expect(shortFacts.vwapEvidence?.side).toBe('BELOW_VWAP')
      expect(shortFacts.vwapEvidence?.posture).toBe('FAVORABLE')
      expect(shortFacts.orderFlowEvidence?.quoteDepthBalance).toBe('FAVORABLE_HEAVY')
      const shortBuilt = Result.getOrThrow(openingRangeBreakoutSetup.entry.present(shortFacts))
      const shortChartKey = shortBuilt.state['chart'] as string
      expect(JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(shortChartKey)).toBe(true)
      expect(shortBuilt.state['opening_range']).toEqual(
        expect.objectContaining({ boundary_side: 'below_opening_range_low' }),
      )
      expect(shortBuilt.state['vwap']).toEqual(
        expect.objectContaining({ side: 'below_vwap', posture: 'favorable_vwap' }),
      )
    }

    // 6. Both ENTRY and MANAGE question sets pass SingleStageQuestionSchema + lintSingleStageQuestions,
    //    and every added evidence field is referenced by `inspect` (zero wasted unread evidence blocks).
    const entryQuestionIssues: SingleStageJaggednessLintIssue[] = []
    lintSingleStageQuestions(
      OPENING_RANGE_ENTRY_QUESTIONS,
      { maxQuestions: 16, boxForbiddenDetail: 'no box', choiceCompanionNouls: ORB_ENTRY_CHOICE_COMPANION_NOULS },
      entryQuestionIssues,
    )
    expect(entryQuestionIssues).toEqual([])
    const entryInspected = new Set<string>()
    for (const question of Object.values(OPENING_RANGE_ENTRY_QUESTIONS)) {
      expect(Result.isSuccess(Schema.decodeUnknownResult(SingleStageQuestionSchema)(question))).toBe(true)
      for (const path of question.instructions.inspect) {
        expect(path in entryBuilt.state).toBe(true)
        entryInspected.add(path)
      }
    }
    for (const requiredEvidenceField of ['chart', 'opening_range', 'vwap', 'order_flow', 'rvol']) {
      expect(entryInspected.has(requiredEvidenceField)).toBe(true)
    }

    const exitQuestionIssues: SingleStageJaggednessLintIssue[] = []
    lintSingleStageQuestions(
      OPENING_RANGE_EXIT_QUESTIONS,
      { maxQuestions: 16, boxForbiddenDetail: 'no box', choiceCompanionNouls: ORB_EXIT_CHOICE_COMPANION_NOULS },
      exitQuestionIssues,
    )
    expect(exitQuestionIssues).toEqual([])
    const exitInspected = new Set<string>()
    for (const question of Object.values(OPENING_RANGE_EXIT_QUESTIONS)) {
      expect(Result.isSuccess(Schema.decodeUnknownResult(SingleStageQuestionSchema)(question))).toBe(true)
      for (const path of question.instructions.inspect) {
        expect(path in manageBuilt.state).toBe(true)
        exitInspected.add(path)
      }
    }
    for (const requiredEvidenceField of ['chart', 'opening_range', 'position', 'vwap', 'order_flow', 'rvol']) {
      expect(exitInspected.has(requiredEvidenceField)).toBe(true)
    }

    // 7. Regression: omitted or wrong-side stopPriceMicros on MANAGE facts NEVER synthesizes a stop or exact-stop legend.
    const { stopPriceMicros: _omittedStop, ...manageWithoutStop } = manageFacts
    const omittedStopBuilt = Result.getOrThrow(openingRangeBreakoutSetup.exit.present(manageWithoutStop))
    expect(omittedStopBuilt.state['chart']).toBe('UNAVAILABLE')
    expect('legend' in omittedStopBuilt.state).toBe(false)
    expect(omittedStopBuilt.request.assets).toBeUndefined()
    expect(omittedStopBuilt.body).not.toContain('exact protective stop')
    expect(Result.isSuccess(validateSetupExitAdviceRequest(omittedStopBuilt.request, 'AAPL'))).toBe(true)
    const omittedStopIssues: SingleStageJaggednessLintIssue[] = []
    checkSingleStageStateValue(omittedStopBuilt.state, '$.state', omittedStopIssues, new Set())
    expect(omittedStopIssues).toEqual([])

    const wrongSideStopFacts: OpeningRangeManagementFacts = {
      ...manageFacts,
      // LONG stop above fillPriceMicros ('101410000') is invalid and must NOT be replaced by a fabricated fallback.
      stopPriceMicros: '103000000',
    }
    const wrongSideStopBuilt = Result.getOrThrow(openingRangeBreakoutSetup.exit.present(wrongSideStopFacts))
    expect(wrongSideStopBuilt.state['chart']).toBe('UNAVAILABLE')
    expect('legend' in wrongSideStopBuilt.state).toBe(false)
    expect(wrongSideStopBuilt.request.assets).toBeUndefined()
    expect(wrongSideStopBuilt.body).not.toContain('exact protective stop')
    expect(Result.isSuccess(validateSetupExitAdviceRequest(wrongSideStopBuilt.request, 'AAPL'))).toBe(true)

    // 8. Regression: explicit future-bar lookahead (eventAt >= windowEndAt OR availableAt > observedAt)
    //    is strictly excluded from chartBars, visibleSessionVwap, vwapEvidence, orderFlowEvidence, and rvolEvidence.
    const futureEventBar: OpeningRangeBar = {
      symbol: 'AAPL',
      eventAt: minuteIso(regularSession.openAt, 17),
      ingestedAt: minuteIso(regularSession.openAt, 18, 200),
      availableAt: minuteIso(regularSession.openAt, 17, 500),
      channel: 'bars',
      final: true,
      open: 150.0,
      high: 160.0,
      low: 149.0,
      close: 159.0,
      volume: 9_000_000,
      sourceOffset: '9001',
    }
    const futureAvailableRevision: OpeningRangeBar = {
      symbol: 'AAPL',
      eventAt: minuteIso(regularSession.openAt, 16),
      ingestedAt: minuteIso(regularSession.openAt, 17, 5_000),
      availableAt: minuteIso(regularSession.openAt, 17, 5_000),
      channel: 'updatedBars',
      final: true,
      open: 101.25,
      high: 120.0,
      low: 90.0,
      close: 118.0,
      volume: 8_000_000,
      sourceOffset: '9002',
    }
    const withLookaheadRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: [...longBars, futureEventBar, futureAvailableRevision],
        latestQuotes: { AAPL: longQuote },
      }),
    )
    expect(withLookaheadRes.kind).toBe('PROPOSAL')
    if (withLookaheadRes.kind === 'PROPOSAL') {
      const lookaheadFacts = withLookaheadRes.proposals[0]!.facts
      expect(lookaheadFacts.chartBars).toEqual(longFacts.chartBars)
      expect(lookaheadFacts.visibleSessionVwap).toEqual(longFacts.visibleSessionVwap)
      expect(lookaheadFacts.vwapEvidence).toEqual(longFacts.vwapEvidence)
      expect(lookaheadFacts.orderFlowEvidence).toEqual(longFacts.orderFlowEvidence)
      expect(lookaheadFacts.rvolEvidence).toEqual(longFacts.rvolEvidence)
    }

    // 9. Regression: zero-volume bars suppress unweighted VWAP chart fallback (chart: 'UNAVAILABLE', no PNG/legend)
    //    and emit UNAVAILABLE for VWAP and RVOL (both tier and volume_bucket).
    const zeroVolOrBars = longBars.map((bar, idx) => (idx < 15 ? { ...bar, volume: 0 } : bar))
    const zeroVolOrRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: zeroVolOrBars,
        latestQuotes: { AAPL: longQuote },
      }),
    )
    expect(zeroVolOrRes.kind).toBe('PROPOSAL')
    if (zeroVolOrRes.kind === 'PROPOSAL') {
      const zeroVolOrFacts = zeroVolOrRes.proposals[0]!.facts
      expect(zeroVolOrFacts.visibleSessionVwap).toBeUndefined()
      expect(zeroVolOrFacts.rvolEvidence?.rvolTier).toBe('UNAVAILABLE')
      expect(zeroVolOrFacts.rvolEvidence?.relativeVolumeRatio).toBeNull()
      const zeroVolOrBuilt = Result.getOrThrow(openingRangeBreakoutSetup.entry.present(zeroVolOrFacts))
      expect(zeroVolOrBuilt.state['chart']).toBe('UNAVAILABLE')
      expect('legend' in zeroVolOrBuilt.state).toBe(false)
      expect(zeroVolOrBuilt.request.assets).toBeUndefined()
      expect(zeroVolOrBuilt.body).not.toContain('intraday session VWAP')
      expect(zeroVolOrBuilt.state['rvol']).toEqual({
        tier: 'UNAVAILABLE',
        volume_bucket: 'UNAVAILABLE',
      })
    }

    const allZeroVolEntryBars = longBars.map((bar) => ({ ...bar, volume: 0 }))
    const allZeroVolEntryRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: allZeroVolEntryBars,
        latestQuotes: { AAPL: longQuote },
      }),
    )
    expect(allZeroVolEntryRes.kind).toBe('PROPOSAL')
    if (allZeroVolEntryRes.kind === 'PROPOSAL') {
      const allZeroEntryFacts = allZeroVolEntryRes.proposals[0]!.facts
      expect(allZeroEntryFacts.chartBars).toHaveLength(17)
      expect(allZeroEntryFacts.visibleSessionVwap).toBeUndefined()
      expect(allZeroEntryFacts.vwapEvidence?.sessionVwap).toBeNull()
      expect(allZeroEntryFacts.vwapEvidence?.posture).toBe('UNAVAILABLE')
      const allZeroEntryBuilt = Result.getOrThrow(openingRangeBreakoutSetup.entry.present(allZeroEntryFacts))
      expect(allZeroEntryBuilt.state['chart']).toBe('UNAVAILABLE')
      expect('legend' in allZeroEntryBuilt.state).toBe(false)
      expect(allZeroEntryBuilt.request.assets).toBeUndefined()
      expect(allZeroEntryBuilt.body).not.toContain('intraday session VWAP')
      expect(allZeroEntryBuilt.state['vwap']).toEqual({
        side: 'UNAVAILABLE',
        posture: 'UNAVAILABLE',
        distance_band: 'UNAVAILABLE',
      })
      expect(allZeroEntryBuilt.state['rvol']).toEqual({
        tier: 'UNAVAILABLE',
        volume_bucket: 'UNAVAILABLE',
      })
      const allZeroEntryIssues: SingleStageJaggednessLintIssue[] = []
      checkSingleStageStateValue(allZeroEntryBuilt.state, '$.state', allZeroEntryIssues, new Set())
      expect(allZeroEntryIssues).toEqual([])
    }

    const allZeroVolManageCheckpoint = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: longFacts.frozenRange,
      direction: 'LONG',
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      stopPriceMicros: longFacts.bracketMicros.stopPriceMicros.toString(),
      stopDistanceBps: longFacts.bracketMicros.stopDistanceBps,
      maximumHoldExitAt: longFacts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: insideAt,
      calendar: regularCalendar,
      bars: reentryBars.map((bar) => ({ ...bar, volume: 0 })),
      quote: freshQuote('AAPL', insideAt, 100.39, 100.41),
    })
    expect(allZeroVolManageCheckpoint.kind).toBe('CHECKPOINT')
    if (allZeroVolManageCheckpoint.kind === 'CHECKPOINT') {
      expect(allZeroVolManageCheckpoint.facts.visibleSessionVwap).toBeUndefined()
      expect(allZeroVolManageCheckpoint.facts.vwapEvidence?.sessionVwap).toBeNull()
      const allZeroManageBuilt = Result.getOrThrow(
        openingRangeBreakoutSetup.exit.present(allZeroVolManageCheckpoint.facts),
      )
      expect(allZeroManageBuilt.state['chart']).toBe('UNAVAILABLE')
      expect('legend' in allZeroManageBuilt.state).toBe(false)
      expect(allZeroManageBuilt.request.assets).toBeUndefined()
      expect(allZeroManageBuilt.body).not.toContain('intraday session VWAP')
      expect(allZeroManageBuilt.state['vwap']).toEqual({
        side: 'UNAVAILABLE',
        posture: 'UNAVAILABLE',
        distance_band: 'UNAVAILABLE',
      })
      expect(allZeroManageBuilt.state['rvol']).toEqual({
        tier: 'UNAVAILABLE',
        volume_bucket: 'UNAVAILABLE',
      })
      expect(Result.isSuccess(validateSetupExitAdviceRequest(allZeroManageBuilt.request, 'AAPL'))).toBe(true)
      const allZeroManageIssues: SingleStageJaggednessLintIssue[] = []
      checkSingleStageStateValue(allZeroManageBuilt.state, '$.state', allZeroManageIssues, new Set())
      expect(allZeroManageIssues).toEqual([])
    }

    // 10. Regression: malformed OHLC bar (high < close) and non-minute-aligned bar are excluded
    //     from BOTH chartBars and cumulative sessionVwap (preventing candle/VWAP divergence).
    const cleanBarsWithGap = buildBars({
      symbol: 'AAPL',
      openAt: regularSession.openAt,
      postRangeCloses: [100.5, 101.25, 101.4],
      skipMinutes: [15],
    })
    const evalAt18 = minuteIso(regularSession.openAt, 18, 1_000)
    const cleanGapRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: evalAt18,
        bars: cleanBarsWithGap,
        latestQuotes: { AAPL: freshQuote('AAPL', evalAt18, 101.39, 101.41) },
      }),
    )
    expect(cleanGapRes.kind).toBe('PROPOSAL')
    const corruptOhlcBar: OpeningRangeBar = {
      symbol: 'AAPL',
      eventAt: minuteIso(regularSession.openAt, 15),
      ingestedAt: minuteIso(regularSession.openAt, 16, 200),
      availableAt: minuteIso(regularSession.openAt, 16, 200),
      channel: 'bars',
      final: true,
      open: 100.5,
      high: 100.6, // malformed: high < close
      low: 100.4,
      close: 199.0,
      volume: 5_000_000,
      sourceOffset: '9003',
    }
    const misalignedBar: OpeningRangeBar = {
      symbol: 'AAPL',
      eventAt: minuteIso(regularSession.openAt, 15, 30_000),
      ingestedAt: minuteIso(regularSession.openAt, 16, 30_200),
      availableAt: minuteIso(regularSession.openAt, 16, 30_200),
      channel: 'bars',
      final: true,
      open: 180.0,
      high: 181.0,
      low: 179.0,
      close: 180.5,
      volume: 5_000_000,
      sourceOffset: '9004',
    }
    const withCorruptRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: evalAt18,
        bars: [...cleanBarsWithGap, corruptOhlcBar, misalignedBar],
        latestQuotes: { AAPL: freshQuote('AAPL', evalAt18, 101.39, 101.41) },
      }),
    )
    expect(withCorruptRes.kind).toBe('PROPOSAL')
    if (cleanGapRes.kind === 'PROPOSAL' && withCorruptRes.kind === 'PROPOSAL') {
      expect(withCorruptRes.proposals[0]!.facts.chartBars).toEqual(cleanGapRes.proposals[0]!.facts.chartBars)
      expect(withCorruptRes.proposals[0]!.facts.visibleSessionVwap).toEqual(
        cleanGapRes.proposals[0]!.facts.visibleSessionVwap,
      )
      expect(withCorruptRes.proposals[0]!.facts.vwapEvidence).toEqual(cleanGapRes.proposals[0]!.facts.vwapEvidence)
    }

    // 11. Regression: decodeEntryFacts / decodeManagementFacts rejects non-empty visibleSessionVwap when chartBars is omitted,
    //     and late-session MANAGE (>135m) uses accurate checkpoint lookback legend wording.
    const serializedEntryWithoutBars = JSON.parse(JSON.stringify(proposedLeg!.entryFacts)) as Record<string, unknown>
    delete serializedEntryWithoutBars['chartBars']
    expect(Result.isFailure(openingRangeBreakoutSetup.workflow!.decodeEntryFacts(serializedEntryWithoutBars))).toBe(
      true,
    )

    const serializedManageWithoutBars = JSON.parse(JSON.stringify(manageFacts)) as Record<string, unknown>
    delete serializedManageWithoutBars['chartBars']
    expect(
      Result.isFailure(openingRangeBreakoutSetup.workflow!.decodeManagementFacts(serializedManageWithoutBars)),
    ).toBe(true)

    const lateManageAt = minuteIso(regularSession.openAt, 155, 1_000)
    const lateManageCloses = [...Array.from({ length: 139 }, () => 101.4), 100.5]
    const lateManageCheckpoint = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: longFacts.frozenRange,
      direction: 'LONG',
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      stopPriceMicros: longFacts.bracketMicros.stopPriceMicros.toString(),
      stopDistanceBps: longFacts.bracketMicros.stopDistanceBps,
      maximumHoldExitAt: minuteIso(regularSession.openAt, 200),
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: lateManageAt,
      calendar: regularCalendar,
      bars: buildBars({ symbol: 'AAPL', openAt: regularSession.openAt, postRangeCloses: lateManageCloses }),
      quote: freshQuote('AAPL', lateManageAt, 100.49, 100.51),
    })
    expect(lateManageCheckpoint.kind).toBe('CHECKPOINT')
    if (lateManageCheckpoint.kind === 'CHECKPOINT') {
      const lateManageBuilt = Result.getOrThrow(openingRangeBreakoutSetup.exit.present(lateManageCheckpoint.facts))
      const lateManageLegend = lateManageBuilt.state['legend'] as Record<string, string>
      expect(lateManageLegend['blue_shaded_band']).toContain('latest checkpoint lookback candle span')
      expect(lateManageLegend['blue_shaded_band']).not.toContain('recent breakout confirmation')
    }
  })

  test('omits chart and legend instead of fabricating stops when ENTRY or MANAGE stop geometry is missing or invalid', () => {
    const readyAt = minuteIso(regularSession.openAt, 17, 1_000)
    const insideAt = minuteIso(regularSession.openAt, 21, 1_000)
    const longBars = buildBars({ symbol: 'AAPL', openAt: regularSession.openAt, postRangeCloses: [101.25, 101.4] })
    const longRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: longBars,
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(longRes.kind).toBe('PROPOSAL')
    if (longRes.kind !== 'PROPOSAL') return
    const longFacts = longRes.proposals[0]!.facts

    const shortBars = buildBars({ symbol: 'NVDA', openAt: regularSession.openAt, postRangeCloses: [99.8, 99.6] })
    const shortRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('NVDA'),
      buildInput({
        observedAt: readyAt,
        bars: shortBars,
        latestQuotes: { NVDA: freshQuote('NVDA', readyAt, 99.59, 99.61) },
      }),
    )
    expect(shortRes.kind).toBe('PROPOSAL')
    if (shortRes.kind !== 'PROPOSAL') return
    const shortFacts = shortRes.proposals[0]!.facts

    const longReentryBars = buildBars({
      symbol: 'AAPL',
      openAt: regularSession.openAt,
      postRangeCloses: [101.25, 101.4, 101.6, 101.7, 101.5, 100.4],
    })
    const shortReentryBars = buildBars({
      symbol: 'NVDA',
      openAt: regularSession.openAt,
      postRangeCloses: [99.8, 99.6, 99.5, 99.4, 99.6, 100.4],
    })

    const assertNoChartState = (
      built: { readonly state: Readonly<Record<string, unknown>>; readonly request: JevRequest },
      symbol: string,
      isManage: boolean,
    ) => {
      expect(built.state['chart']).toBe('UNAVAILABLE')
      expect('legend' in built.state).toBe(false)
      expect(built.request.assets).toBeUndefined()
      expect(built.state['opening_range']).toBeDefined()
      expect(built.state['vwap']).toBeDefined()
      expect(built.state['order_flow']).toBeDefined()
      expect(built.state['rvol']).toBeDefined()
      if (isManage) {
        expect(built.state['position']).toBeDefined()
        expect(Result.isSuccess(validateSetupExitAdviceRequest(built.request, symbol))).toBe(true)
      }
      const issues: SingleStageJaggednessLintIssue[] = []
      checkSingleStageStateValue(built.state, '$.state', issues, new Set())
      expect(issues).toEqual([])
    }

    // 1. Omitted stopPriceMicros with orphan stopDistanceBps in positionSourceMeta drops both and still interprets EXIT/HOLD.
    const omittedWorkflow = openingRangeBreakoutSetup.workflow!.evaluateManagementCheckpoint({
      symbol: 'AAPL',
      direction: 'LONG',
      tag: OPENING_RANGE_TAGS.long,
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      maximumHoldExitAt: longFacts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: insideAt,
      calendar: regularCalendar,
      bars: longReentryBars,
      quote: freshQuote('AAPL', insideAt, 100.39, 100.41),
      positionSourceMeta: {
        frozenRange: longFacts.frozenRange,
        stopDistanceBps: 60,
      },
    })
    expect(omittedWorkflow.kind).toBe('CHECKPOINT')
    if (omittedWorkflow.kind !== 'CHECKPOINT') return
    expect(omittedWorkflow.facts.stopPriceMicros).toBeUndefined()
    expect(omittedWorkflow.facts.stopDistanceBps).toBeUndefined()
    const coldOmitted = Result.getOrThrow(
      openingRangeBreakoutSetup.workflow!.decodeManagementFacts(JSON.parse(JSON.stringify(omittedWorkflow.facts))),
    )
    expect(coldOmitted.stopPriceMicros).toBeUndefined()
    expect(coldOmitted.stopDistanceBps).toBeUndefined()
    const coldOmittedBuilt = Result.getOrThrow(openingRangeBreakoutSetup.exit.present(coldOmitted))
    assertNoChartState(coldOmittedBuilt, 'AAPL', true)
    expect(
      openingRangeBreakoutSetup.exit.interpret(dispatchVerified(coldOmittedBuilt, makeExitResponse(true)), coldOmitted)
        .decision,
    ).toBe('EXIT')
    expect(
      openingRangeBreakoutSetup.exit.interpret(dispatchVerified(coldOmittedBuilt, makeExitResponse(false)), coldOmitted)
        .decision,
    ).toBe('HOLD')

    // 2. Non-positive stopDistanceBps is rejected by decodeManagementFacts.
    expect(
      Result.isFailure(
        openingRangeBreakoutSetup.workflow!.decodeManagementFacts({
          ...JSON.parse(JSON.stringify(omittedWorkflow.facts)),
          stopDistanceBps: 0,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        openingRangeBreakoutSetup.workflow!.decodeManagementFacts({
          ...JSON.parse(JSON.stringify(omittedWorkflow.facts)),
          stopDistanceBps: -10,
        }),
      ),
    ).toBe(true)

    // 3. Invalid / inverted / malformed stopPriceMicros or missing fillPriceMicros on MANAGE (LONG & SHORT).
    const validLongCheckpoint = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: longFacts.frozenRange,
      direction: 'LONG',
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      stopPriceMicros: '100800000',
      stopDistanceBps: 60,
      maximumHoldExitAt: longFacts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: insideAt,
      calendar: regularCalendar,
      bars: longReentryBars,
      quote: freshQuote('AAPL', insideAt, 100.39, 100.41),
    })
    expect(validLongCheckpoint.kind).toBe('CHECKPOINT')
    if (validLongCheckpoint.kind !== 'CHECKPOINT') return
    const validLongBase = validLongCheckpoint.facts
    const { stopPriceMicros: _longStop, ...validLongWithoutStop } = validLongBase
    for (const invalidStop of ['101410000', '102000000', '0', 'abc', undefined]) {
      const facts: OpeningRangeManagementFacts = {
        ...validLongWithoutStop,
        ...(invalidStop === undefined ? {} : { stopPriceMicros: invalidStop }),
      }
      assertNoChartState(Result.getOrThrow(openingRangeBreakoutSetup.exit.present(facts)), 'AAPL', true)
    }
    const { fillPriceMicros: _omittedLongFill, ...longWithoutFill } = validLongBase
    assertNoChartState(Result.getOrThrow(openingRangeBreakoutSetup.exit.present(longWithoutFill)), 'AAPL', true)

    const validShortCheckpoint = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: shortFacts.frozenRange,
      direction: 'SHORT',
      openedAt: readyAt,
      fillPriceMicros: '99590000',
      stopPriceMicros: '100200000',
      stopDistanceBps: 60,
      maximumHoldExitAt: shortFacts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: insideAt,
      calendar: regularCalendar,
      bars: shortReentryBars,
      quote: freshQuote('NVDA', insideAt, 100.39, 100.41),
    })
    expect(validShortCheckpoint.kind).toBe('CHECKPOINT')
    if (validShortCheckpoint.kind !== 'CHECKPOINT') return
    const validShortBase = validShortCheckpoint.facts
    const { stopPriceMicros: _shortStop, ...validShortWithoutStop } = validShortBase
    for (const invalidStop of ['99590000', '99000000', '0', 'abc', undefined]) {
      const facts: OpeningRangeManagementFacts = {
        ...validShortWithoutStop,
        ...(invalidStop === undefined ? {} : { stopPriceMicros: invalidStop }),
      }
      assertNoChartState(Result.getOrThrow(openingRangeBreakoutSetup.exit.present(facts)), 'NVDA', true)
    }
    const { fillPriceMicros: _omittedShortFill, ...shortWithoutFill } = validShortBase
    assertNoChartState(Result.getOrThrow(openingRangeBreakoutSetup.exit.present(shortWithoutFill)), 'NVDA', true)

    // 4. Two distinct valid stopPriceMicros render distinct valid 4-bit indexed PNG charts (LONG & SHORT).
    const longChartA = Result.getOrThrow(openingRangeBreakoutSetup.exit.present(validLongBase))
    const longChartB = Result.getOrThrow(
      openingRangeBreakoutSetup.exit.present({ ...validLongBase, stopPriceMicros: '100400000' }),
    )
    const longKeyA = longChartA.state['chart'] as string
    const longKeyB = longChartB.state['chart'] as string
    expect(JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(longKeyA)).toBe(true)
    expect(JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(longKeyB)).toBe(true)
    expect(longKeyA).not.toBe(longKeyB)
    expect(
      Result.getOrThrow(inspectIndexedPng(Buffer.from(longChartA.request.assets![longKeyA]!.data_base64, 'base64')))
        .bitDepth,
    ).toBe(4)

    const shortChartA = Result.getOrThrow(openingRangeBreakoutSetup.exit.present(validShortBase))
    const shortChartB = Result.getOrThrow(
      openingRangeBreakoutSetup.exit.present({ ...validShortBase, stopPriceMicros: '100600000' }),
    )
    const shortKeyA = shortChartA.state['chart'] as string
    const shortKeyB = shortChartB.state['chart'] as string
    expect(JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(shortKeyA)).toBe(true)
    expect(JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(shortKeyB)).toBe(true)
    expect(shortKeyA).not.toBe(shortKeyB)
    expect(
      Result.getOrThrow(inspectIndexedPng(Buffer.from(shortChartA.request.assets![shortKeyA]!.data_base64, 'base64')))
        .bitDepth,
    ).toBe(4)

    // 5. Invalid stop ordering on ENTRY (LONG & SHORT) degrades cleanly to UNAVAILABLE instead of synthesizing a stop.
    for (const badLongStop of [
      longFacts.bracketMicros.entryLimitPriceMicros,
      longFacts.bracketMicros.entryLimitPriceMicros + 500_000n,
    ]) {
      assertNoChartState(
        Result.getOrThrow(
          openingRangeBreakoutSetup.entry.present({
            ...longFacts,
            bracketMicros: { ...longFacts.bracketMicros, stopPriceMicros: badLongStop },
          }),
        ),
        'AAPL',
        false,
      )
    }
    for (const badShortStop of [
      shortFacts.bracketMicros.entryLimitPriceMicros,
      shortFacts.bracketMicros.entryLimitPriceMicros - 500_000n,
    ]) {
      assertNoChartState(
        Result.getOrThrow(
          openingRangeBreakoutSetup.entry.present({
            ...shortFacts,
            bracketMicros: { ...shortFacts.bracketMicros, stopPriceMicros: badShortStop },
          }),
        ),
        'NVDA',
        false,
      )
    }
  })

  test('omits chart and VWAP legend when session VWAP is unavailable on leading or all zero-volume bars, but keeps valid late-session curves', () => {
    const readyAt = minuteIso(regularSession.openAt, 17, 1_000)
    const insideAt = minuteIso(regularSession.openAt, 21, 1_000)
    const longBars = buildBars({ symbol: 'AAPL', openAt: regularSession.openAt, postRangeCloses: [101.25, 101.4] })
    const longRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: longBars,
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(longRes.kind).toBe('PROPOSAL')
    if (longRes.kind !== 'PROPOSAL') return
    const longFacts = longRes.proposals[0]!.facts

    const reentryBars = buildBars({
      symbol: 'AAPL',
      openAt: regularSession.openAt,
      postRangeCloses: [101.25, 101.4, 101.6, 101.7, 101.5, 100.4],
    })

    const assertNoChartOrVwapLegend = (
      built: { readonly state: Readonly<Record<string, unknown>>; readonly request: JevRequest; readonly body: string },
      isManage: boolean,
    ) => {
      expect(built.state['chart']).toBe('UNAVAILABLE')
      expect('legend' in built.state).toBe(false)
      expect(built.request.assets).toBeUndefined()
      expect(built.body).not.toContain('intraday session VWAP curve')
      if (isManage) {
        expect(Result.isSuccess(validateSetupExitAdviceRequest(built.request, 'AAPL'))).toBe(true)
      }
      const issues: SingleStageJaggednessLintIssue[] = []
      checkSingleStageStateValue(built.state, '$.state', issues, new Set())
      expect(issues).toEqual([])
    }

    // 1. Leading zero-volume bars in the visible window on MANAGE omit visibleSessionVwap & chart, yet still interpret EXIT/HOLD.
    const leadingZeroManageBars = reentryBars.map((bar, idx) => (idx < 5 ? { ...bar, volume: 0 } : bar))
    const leadingZeroManage = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: longFacts.frozenRange,
      direction: 'LONG',
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      stopPriceMicros: longFacts.bracketMicros.stopPriceMicros.toString(),
      stopDistanceBps: longFacts.bracketMicros.stopDistanceBps,
      maximumHoldExitAt: longFacts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: insideAt,
      calendar: regularCalendar,
      bars: leadingZeroManageBars,
      quote: freshQuote('AAPL', insideAt, 100.39, 100.41),
    })
    expect(leadingZeroManage.kind).toBe('CHECKPOINT')
    if (leadingZeroManage.kind !== 'CHECKPOINT') return
    expect(leadingZeroManage.facts.visibleSessionVwap).toBeUndefined()
    const leadingZeroManageBuilt = Result.getOrThrow(openingRangeBreakoutSetup.exit.present(leadingZeroManage.facts))
    assertNoChartOrVwapLegend(leadingZeroManageBuilt, true)
    expect(
      openingRangeBreakoutSetup.exit.interpret(
        dispatchVerified(leadingZeroManageBuilt, makeExitResponse(true)),
        leadingZeroManage.facts,
      ).decision,
    ).toBe('EXIT')
    expect(
      openingRangeBreakoutSetup.exit.interpret(
        dispatchVerified(leadingZeroManageBuilt, makeExitResponse(false)),
        leadingZeroManage.facts,
      ).decision,
    ).toBe('HOLD')

    // 2. All zero-volume bars in session (ENTRY and MANAGE) set vwap side UNAVAILABLE and omit chart/legend.
    const allZeroEntryRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: longBars.map((bar) => ({ ...bar, volume: 0 })),
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(allZeroEntryRes.kind).toBe('PROPOSAL')
    if (allZeroEntryRes.kind !== 'PROPOSAL') return
    const allZeroEntryFacts = allZeroEntryRes.proposals[0]!.facts
    expect(allZeroEntryFacts.vwapEvidence?.side).toBe('UNAVAILABLE')
    expect(allZeroEntryFacts.visibleSessionVwap).toBeUndefined()
    assertNoChartOrVwapLegend(Result.getOrThrow(openingRangeBreakoutSetup.entry.present(allZeroEntryFacts)), false)

    const allZeroManage = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: longFacts.frozenRange,
      direction: 'LONG',
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      stopPriceMicros: longFacts.bracketMicros.stopPriceMicros.toString(),
      stopDistanceBps: longFacts.bracketMicros.stopDistanceBps,
      maximumHoldExitAt: longFacts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: insideAt,
      calendar: regularCalendar,
      bars: reentryBars.map((bar) => ({ ...bar, volume: 0 })),
      quote: freshQuote('AAPL', insideAt, 100.39, 100.41),
    })
    expect(allZeroManage.kind).toBe('CHECKPOINT')
    if (allZeroManage.kind !== 'CHECKPOINT') return
    expect(allZeroManage.facts.vwapEvidence?.side).toBe('UNAVAILABLE')
    expect(allZeroManage.facts.visibleSessionVwap).toBeUndefined()
    assertNoChartOrVwapLegend(Result.getOrThrow(openingRangeBreakoutSetup.exit.present(allZeroManage.facts)), true)

    // 3. Omitted visibleSessionVwap with non-empty chartBars (ENTRY and MANAGE) omits chart/legend instead of synthesizing VWAP.
    const { visibleSessionVwap: _omitEntryVwap, ...entryWithoutVwap } = longFacts
    expect(entryWithoutVwap.chartBars?.length).toBeGreaterThan(0)
    assertNoChartOrVwapLegend(Result.getOrThrow(openingRangeBreakoutSetup.entry.present(entryWithoutVwap)), false)

    const validManage = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: longFacts.frozenRange,
      direction: 'LONG',
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      stopPriceMicros: longFacts.bracketMicros.stopPriceMicros.toString(),
      stopDistanceBps: longFacts.bracketMicros.stopDistanceBps,
      maximumHoldExitAt: longFacts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: insideAt,
      calendar: regularCalendar,
      bars: reentryBars,
      quote: freshQuote('AAPL', insideAt, 100.39, 100.41),
    })
    expect(validManage.kind).toBe('CHECKPOINT')
    if (validManage.kind !== 'CHECKPOINT') return
    const { visibleSessionVwap: _omitManageVwap, ...manageWithoutVwap } = validManage.facts
    expect(manageWithoutVwap.chartBars?.length).toBeGreaterThan(0)
    assertNoChartOrVwapLegend(Result.getOrThrow(openingRangeBreakoutSetup.exit.present(manageWithoutVwap)), true)

    // 4. Late-session (>120m) window where zero-volume bars precede the visible 120-bar window preserves true cumulative VWAP and renders chart.
    const lateSessionCloses = [...Array.from({ length: 133 }, () => 100.5), 101.25, 101.4]
    const lateAt = minuteIso(regularSession.openAt, 150, 1_000)
    const lateBars = buildBars({
      symbol: 'AAPL',
      openAt: regularSession.openAt,
      postRangeCloses: lateSessionCloses,
    }).map((bar, idx) => (idx < 5 ? { ...bar, volume: 0 } : bar))
    const lateRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: lateAt,
        bars: lateBars,
        latestQuotes: { AAPL: freshQuote('AAPL', lateAt, 101.39, 101.41) },
      }),
    )
    expect(lateRes.kind).toBe('PROPOSAL')
    if (lateRes.kind !== 'PROPOSAL') return
    const lateFacts = lateRes.proposals[0]!.facts
    expect(lateFacts.chartBars).toHaveLength(120)
    expect(lateFacts.visibleSessionVwap).toHaveLength(120)
    const lateBuilt = Result.getOrThrow(openingRangeBreakoutSetup.entry.present(lateFacts))
    expect(JEV_EXIT_ADVICE_CHART_ASSET_KEY_PATTERN.test(lateBuilt.state['chart'] as string)).toBe(true)
    const lateLegend = lateBuilt.state['legend'] as Record<string, string>
    expect(lateLegend['amber_solid_line']).toContain('intraday session VWAP curve')
  })

  test('distinguishes OHLC candle-close location proxy from unavailable trade-side flow and observed quote depth', () => {
    const closeAtHighBar: OpeningRangeBar = {
      symbol: 'AAPL',
      eventAt: minuteIso(regularSession.openAt, 16),
      ingestedAt: minuteIso(regularSession.openAt, 17, 200),
      channel: 'bars',
      final: true,
      open: 100.2,
      high: 101.0,
      low: 100.0,
      close: 101.0,
      volume: 50_000,
    }
    const closeAtLowBar: OpeningRangeBar = {
      symbol: 'AAPL',
      eventAt: minuteIso(regularSession.openAt, 16),
      ingestedAt: minuteIso(regularSession.openAt, 17, 200),
      channel: 'bars',
      final: true,
      open: 100.8,
      high: 101.0,
      low: 100.0,
      close: 100.0,
      volume: 50_000,
    }
    const zeroVolumeBar: OpeningRangeBar = { ...closeAtHighBar, volume: 0 }

    const legacyKeys = [
      'buyVolume',
      'sellVolume',
      'netVolumeDelta',
      'directionalImbalanceRatio',
      'barImbalancePosture',
    ] as const

    // 1. OHLC-only (no quote): leaves trade-side flow and quote depth UNAVAILABLE, exposes close-location proxy only.
    const ohlcLong = computeOpeningRangeOrderFlowEvidence([closeAtHighBar], undefined, 'LONG')
    const ohlcShort = computeOpeningRangeOrderFlowEvidence([closeAtHighBar], undefined, 'SHORT')
    for (const ev of [ohlcLong, ohlcShort]) {
      expect(ev.availability).toBe('UNAVAILABLE')
      expect(ev.tradeSideFlowAvailability).toBe('UNAVAILABLE')
      expect(ev.quoteDepthAvailability).toBe('UNAVAILABLE')
      expect(ev.quoteDepthImbalanceRatio).toBeNull()
      expect(ev.quoteDepthBalance).toBe('UNAVAILABLE')
      for (const legacyKey of legacyKeys) {
        expect(legacyKey in ev).toBe(false)
      }
    }
    expect(ohlcLong.candleCloseLocationRatio).toBe(1)
    expect(ohlcLong.candleCloseLocationPosture).toBe('STRONG_FAVORABLE')
    expect(ohlcShort.candleCloseLocationRatio).toBe(-1)
    expect(ohlcShort.candleCloseLocationPosture).toBe('STRONG_ADVERSE')

    // 2. Observed quote depth stays completely separate from candle-close location proxy (both LONG and SHORT).
    const bidHeavyQuote: OpeningRangeQuote = {
      symbol: 'AAPL',
      eventAt: minuteIso(regularSession.openAt, 17, 500),
      bidPrice: 100.0,
      askPrice: 100.02,
      bidSize: 1200,
      askSize: 200,
    }
    const askHeavyQuote: OpeningRangeQuote = {
      symbol: 'AAPL',
      eventAt: minuteIso(regularSession.openAt, 17, 500),
      bidPrice: 100.98,
      askPrice: 101.0,
      bidSize: 200,
      askSize: 1200,
    }
    const longDivergent = computeOpeningRangeOrderFlowEvidence([closeAtLowBar], bidHeavyQuote, 'LONG')
    expect(longDivergent.availability).toBe('UNAVAILABLE')
    expect(longDivergent.tradeSideFlowAvailability).toBe('UNAVAILABLE')
    expect(longDivergent.candleCloseLocationRatio).toBe(-1)
    expect(longDivergent.candleCloseLocationPosture).toBe('STRONG_ADVERSE')
    expect(longDivergent.quoteDepthAvailability).toBe('AVAILABLE')
    expect(longDivergent.quoteDepthBalance).toBe('FAVORABLE_HEAVY')
    expect(longDivergent.quoteDepthImbalanceRatio).toBeGreaterThan(0.5)

    const shortDivergent = computeOpeningRangeOrderFlowEvidence([closeAtHighBar], askHeavyQuote, 'SHORT')
    expect(shortDivergent.availability).toBe('UNAVAILABLE')
    expect(shortDivergent.tradeSideFlowAvailability).toBe('UNAVAILABLE')
    expect(shortDivergent.candleCloseLocationRatio).toBe(-1)
    expect(shortDivergent.candleCloseLocationPosture).toBe('STRONG_ADVERSE')
    expect(shortDivergent.quoteDepthAvailability).toBe('AVAILABLE')
    expect(shortDivergent.quoteDepthBalance).toBe('FAVORABLE_HEAVY')
    expect(shortDivergent.quoteDepthImbalanceRatio).toBeGreaterThan(0.5)

    // Zero-volume bar leaves proxy UNAVAILABLE while preserving actual observed quote depth.
    const zeroVolWithQuote = computeOpeningRangeOrderFlowEvidence([zeroVolumeBar], bidHeavyQuote, 'LONG')
    expect(zeroVolWithQuote.availability).toBe('UNAVAILABLE')
    expect(zeroVolWithQuote.tradeSideFlowAvailability).toBe('UNAVAILABLE')
    expect(zeroVolWithQuote.candleCloseLocationRatio).toBeNull()
    expect(zeroVolWithQuote.candleCloseLocationPosture).toBe('UNAVAILABLE')
    expect(zeroVolWithQuote.quoteDepthAvailability).toBe('AVAILABLE')
    expect(zeroVolWithQuote.quoteDepthBalance).toBe('FAVORABLE_HEAVY')

    // Presented ENTRY & MANAGE Jev states keep trade_side_imbalance unavailable while exposing OHLC-only proxy.
    const readyAt = minuteIso(regularSession.openAt, 17, 1_000)
    const insideAt = minuteIso(regularSession.openAt, 21, 1_000)
    const longRes = evaluateOpeningRangeBreakout(
      openingRangeBreakoutSetup.ref,
      singleSymbolParams('AAPL'),
      buildInput({
        observedAt: readyAt,
        bars: buildBars({ symbol: 'AAPL', openAt: regularSession.openAt, postRangeCloses: [101.25, 101.4] }),
        latestQuotes: { AAPL: freshQuote('AAPL', readyAt, 101.39, 101.41) },
      }),
    )
    expect(longRes.kind).toBe('PROPOSAL')
    if (longRes.kind !== 'PROPOSAL') return
    const entryOhlcOnlyFacts: OpeningRangeEntryFacts = {
      ...longRes.proposals[0]!.facts,
      orderFlowEvidence: ohlcLong,
    }
    const entryOhlcBuilt = Result.getOrThrow(openingRangeBreakoutSetup.entry.present(entryOhlcOnlyFacts))
    expect(entryOhlcBuilt.state['order_flow']).toEqual({
      availability: 'UNAVAILABLE',
      trade_side_imbalance: 'UNAVAILABLE',
      candle_close_location_proxy: 'strong_favorable',
      recent_bar_path: 'favorable_steady',
      quote_depth_availability: 'UNAVAILABLE',
      quote_depth_balance: 'UNAVAILABLE',
      spread_condition: 'tight_spread',
    })
    const entryOhlcIssues: SingleStageJaggednessLintIssue[] = []
    checkSingleStageStateValue(entryOhlcBuilt.state, '$.state', entryOhlcIssues, new Set(), {
      path: '$.state.chart',
      value: entryOhlcBuilt.state['chart'] as string,
    })
    expect(entryOhlcIssues).toEqual([])

    const manageRes = evaluateFrozenRangeReentryCheckpoint({
      frozenRange: longRes.proposals[0]!.facts.frozenRange,
      direction: 'LONG',
      openedAt: readyAt,
      fillPriceMicros: '101410000',
      stopPriceMicros: longRes.proposals[0]!.facts.bracketMicros.stopPriceMicros.toString(),
      stopDistanceBps: longRes.proposals[0]!.facts.bracketMicros.stopDistanceBps,
      maximumHoldExitAt: longRes.proposals[0]!.facts.maximumHoldExitAt,
      maximumQuoteAgeMs: 5_000,
      decisionDelaySeconds: 1,
      observedAt: insideAt,
      calendar: regularCalendar,
      bars: buildBars({
        symbol: 'AAPL',
        openAt: regularSession.openAt,
        postRangeCloses: [101.25, 101.4, 101.6, 101.7, 101.5, 100.4],
      }),
      quote: freshQuote('AAPL', insideAt, 100.39, 100.41),
    })
    expect(manageRes.kind).toBe('CHECKPOINT')
    if (manageRes.kind !== 'CHECKPOINT') return
    const manageOhlcOnlyFacts: OpeningRangeManagementFacts = {
      ...manageRes.facts,
      orderFlowEvidence: ohlcLong,
    }
    const manageOhlcBuilt = Result.getOrThrow(openingRangeBreakoutSetup.exit.present(manageOhlcOnlyFacts))
    expect(manageOhlcBuilt.state['order_flow']).toEqual(
      expect.objectContaining({
        availability: 'UNAVAILABLE',
        trade_side_imbalance: 'UNAVAILABLE',
        candle_close_location_proxy: 'strong_favorable',
        quote_depth_availability: 'UNAVAILABLE',
        quote_depth_balance: 'UNAVAILABLE',
      }),
    )
    expect(Result.isSuccess(validateSetupExitAdviceRequest(manageOhlcBuilt.request, 'AAPL'))).toBe(true)
    const manageOhlcIssues: SingleStageJaggednessLintIssue[] = []
    checkSingleStageStateValue(manageOhlcBuilt.state, '$.state', manageOhlcIssues, new Set(), {
      path: '$.state.chart',
      value: manageOhlcBuilt.state['chart'] as string,
    })
    expect(manageOhlcIssues).toEqual([])

    // 3. Jev questions explicitly separate candle close location proxy and quote depth, with no misleading flow claims.
    const entryQuestionsJson = JSON.stringify(OPENING_RANGE_ENTRY_QUESTIONS).toLowerCase()
    const exitQuestionsJson = JSON.stringify(OPENING_RANGE_EXIT_QUESTIONS).toLowerCase()
    for (const json of [entryQuestionsJson, exitQuestionsJson]) {
      expect(json).toContain('candle close location proxy')
      expect(json).toContain('quote depth')
      for (const forbidden of [
        'opposing order flow',
        'supportive order flow',
        'strong order flow',
        'order flow confirmation',
        'bar imbalance',
      ]) {
        expect(json).not.toContain(forbidden)
      }
    }
    const entryIssues: SingleStageJaggednessLintIssue[] = []
    lintSingleStageQuestions(
      OPENING_RANGE_ENTRY_QUESTIONS,
      { maxQuestions: 16, boxForbiddenDetail: 'no box', choiceCompanionNouls: ORB_ENTRY_CHOICE_COMPANION_NOULS },
      entryIssues,
    )
    expect(entryIssues).toEqual([])
    const exitIssues: SingleStageJaggednessLintIssue[] = []
    lintSingleStageQuestions(
      OPENING_RANGE_EXIT_QUESTIONS,
      { maxQuestions: 16, boxForbiddenDetail: 'no box', choiceCompanionNouls: ORB_EXIT_CHOICE_COMPANION_NOULS },
      exitIssues,
    )
    expect(exitIssues).toEqual([])

    // 4. Cold facts decoders reject availability='AVAILABLE', legacy fabricated keys, and inconsistent depth/proxy fields.
    const serializedEntry = JSON.parse(
      JSON.stringify({
        ...longRes.proposals[0]!.facts,
        bracketMicros: {
          entryLimitPriceMicros: longRes.proposals[0]!.facts.bracketMicros.entryLimitPriceMicros.toString(),
          stopPriceMicros: longRes.proposals[0]!.facts.bracketMicros.stopPriceMicros.toString(),
          stopLimitPriceMicros: longRes.proposals[0]!.facts.bracketMicros.stopLimitPriceMicros.toString(),
          safetyTakeProfitPriceMicros:
            longRes.proposals[0]!.facts.bracketMicros.safetyTakeProfitPriceMicros?.toString() ?? null,
          stopDistanceBps: longRes.proposals[0]!.facts.bracketMicros.stopDistanceBps,
        },
      }),
    ) as Record<string, unknown>
    const serializedManage = JSON.parse(JSON.stringify(manageRes.facts)) as Record<string, unknown>
    expect(Result.isSuccess(openingRangeBreakoutSetup.workflow!.decodeEntryFacts(serializedEntry))).toBe(true)
    expect(Result.isSuccess(openingRangeBreakoutSetup.workflow!.decodeManagementFacts(serializedManage))).toBe(true)

    const badOrderFlowPayloads: readonly Record<string, unknown>[] = [
      { ...longDivergent, availability: 'AVAILABLE' },
      { ...longDivergent, tradeSideFlowAvailability: 'AVAILABLE' },
      { ...longDivergent, buyVolume: 100 },
      { ...longDivergent, sellVolume: 50 },
      { ...longDivergent, netVolumeDelta: 50 },
      { ...longDivergent, directionalImbalanceRatio: 0.5 },
      { ...longDivergent, barImbalancePosture: 'FAVORABLE' },
      { ...longDivergent, quoteDepthAvailability: 'UNAVAILABLE' },
      { ...ohlcLong, quoteDepthAvailability: 'AVAILABLE' },
      { ...zeroVolWithQuote, candleCloseLocationRatio: 0.25 },
      { ...longDivergent, candleCloseLocationRatio: 1.5 },
    ]
    for (const bad of badOrderFlowPayloads) {
      expect(
        Result.isFailure(
          openingRangeBreakoutSetup.workflow!.decodeEntryFacts({ ...serializedEntry, orderFlowEvidence: bad }),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          openingRangeBreakoutSetup.workflow!.decodeManagementFacts({ ...serializedManage, orderFlowEvidence: bad }),
        ),
      ).toBe(true)
    }
  })
})
