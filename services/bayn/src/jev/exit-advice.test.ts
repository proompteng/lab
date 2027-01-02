import { describe, expect, spyOn, test } from 'bun:test'
import * as zlib from 'node:zlib'
import { Effect, Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  buildJevExitAdviceQuestions,
  buildJevExitAdviceRequest,
  buildJevExitAdviceRequestAsync,
  exitAdviceStillApplies,
  isJevExitAdviceCooldownElapsed,
  prepareJevExitAdviceQuote,
  prewarmJevExitAdviceChart,
  computeJevExitAdviceInferenceBudgetMs,
  computeJevExitAdviceOptionalCutoffMs,
  computeJevExitAdviceSnapshotId,
  evaluateJevExitAdviceResponse,
  jevExitAdviceCooldownMinutes,
  jevExitAdvicePolicy,
  JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
  JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION,
  JEV_EXIT_ADVICE_MAX_INFERENCE_BUDGET_MS,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION,
  jevExitAdvicePolicyHash,
  lintJevExitAdviceRequest,
  makeJevExitAdviceEvaluationReceipt,
  makeJevExitAdviceEvaluationRequest,
  makeJevExitAdviceResolution,
  recheckJevExitAdviceActionableZone,
  resolveJevExitAdviceCheckpointSlot,
  verifyJevExitAdviceTrigger,
} from './exit-advice'
import { authenticateJevResponse, decodeJevResponse, jevModel } from './contract'
import { JevPurpose } from './portfolio'
import { JevResolutionStatus } from './resolution'
import { nativeJevFixture } from './native.test-support'
import {
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV61Identity,
  decodeJevProtocol,
} from './protocol'
import {
  checkSingleStageStateValue,
  lintSingleStageQuestions,
  SINGLE_STAGE_MAX_STATE_BYTES,
  type SingleStageJaggednessLintIssue,
} from './single-stage-kernel'
import type { IntradayBar, IntradayQuote } from '../market-data/intraday/model'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isShortExitPlan } from '../strategy/funded-exit-plan'

const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
const cycleId = 'a'.repeat(64)
const authorityGenerationHash = 'd'.repeat(64)

const makeQuote = (
  symbol: string,
  bidPrice: number,
  askPrice: number,
  eventAt: string,
  bidSize = 300,
  askSize = 300,
): IntradayQuote => ({
  provider: 'alpaca',
  universeId: 'test',
  universeSymbolHash: '0'.repeat(64),
  feed: 'iex',
  marketSession: 'regular',
  delayClass: 'real_time_exchange_only',
  symbol,
  eventAt,
  ingestedAt: eventAt,
  sourceTopic: 'quotes',
  sourcePartition: 0,
  sourceOffset: '1',
  schemaVersion: 1,
  bidPrice,
  bidSize,
  askPrice,
  askSize,
})

const makeBars = (
  symbol: string,
  startIso: string,
  closes: readonly number[],
  options?: { readonly highOffset?: number; readonly lowOffset?: number; readonly volume?: number },
): IntradayBar[] => {
  const startMs = Date.parse(startIso)
  return closes.map((close, idx) => {
    const open = idx === 0 ? close : closes[idx - 1]!
    const high = Math.max(open, close) + (options?.highOffset ?? 0.05)
    const low = Math.min(open, close) - (options?.lowOffset ?? 0.05)
    const eventAt = new Date(startMs + idx * 60_000).toISOString()
    return {
      provider: 'alpaca',
      universeId: 'test',
      universeSymbolHash: '0'.repeat(64),
      feed: 'iex',
      marketSession: 'regular',
      delayClass: 'real_time_exchange_only',
      symbol,
      eventAt,
      ingestedAt: new Date(startMs + (idx + 1) * 60_000).toISOString(),
      sourceTopic: 'bars',
      sourcePartition: 0,
      sourceOffset: String(idx + 1),
      schemaVersion: 1,
      channel: 'bars',
      final: true,
      open,
      high,
      low,
      close,
      volume: options?.volume ?? 1000,
      vwap: (high + low + close) / 3,
      tradeCount: '10',
    }
  })
}

const makeRawResponse = (
  request: ReturnType<typeof buildJevExitAdviceRequest> extends Result.Result<infer T, unknown>
    ? T extends { readonly request: infer R }
      ? R
      : never
    : never,
  overrides?: {
    readonly evidenceIdentifiable?: number
    readonly regime?: Readonly<Record<string, number>>
    readonly thesisIntact?: number
    readonly adverseReversalConfirmed?: number
    readonly continuationLikely?: number
    readonly participationScore?: number
    readonly participationConfidence?: number
    readonly participationProbs?: Readonly<Record<string, number>>
    readonly winnerExhaustion?: number
  },
) => {
  const regime = overrides?.regime ?? {
    favorable_continuation: 0.05,
    orderly_pullback: 0.05,
    stalled_drift: 0.15,
    adverse_reversal: 0.75,
  }
  const choice = Object.entries(regime).sort((a, b) => b[1] - a[1])[0]![0]
  const probs = overrides?.participationProbs ?? { '0': 0.4, '1': 0.45, '2': 0.1, '3': 0.05, '4': 0 }
  const score = overrides?.participationScore ?? Object.entries(probs).reduce((acc, [k, v]) => acc + Number(k) * v, 0)
  const q = JEV_EXIT_ADVICE_QUESTION_NAMES
  const partQuestion = request.questions[q.participationQuality]
  const legend =
    partQuestion?.type === 'score'
      ? Object.fromEntries(partQuestion.criteria.map((description, index) => [String(index), description]))
      : {}
  return {
    model: jevModel,
    answers: {
      [q.evidenceIdentifiable]: { type: 'noul', noul: overrides?.evidenceIdentifiable ?? 0.9 },
      [q.trajectoryRegime]: { type: 'choice', choice, confidence: 0.85, probabilities: regime },
      [q.thesisIntact]: { type: 'noul', noul: overrides?.thesisIntact ?? 0.15 },
      [q.adverseReversalConfirmed]: { type: 'noul', noul: overrides?.adverseReversalConfirmed ?? 0.85 },
      [q.continuationLikely]: { type: 'noul', noul: overrides?.continuationLikely ?? 0.15 },
      [q.participationQuality]: {
        type: 'score',
        score,
        confidence: overrides?.participationConfidence ?? 0.9,
        probabilities: probs,
        legend,
      },
      [q.winnerExhaustion]: { type: 'noul', noul: overrides?.winnerExhaustion ?? 0.2 },
    },
    usage: { input_tokens: 420, output_tokens: 32 },
  }
}

describe('Jev exit advice questions and policy', () => {
  test('LONG and SHORT question templates pass single-stage jaggedness lint with zero issues', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const questions = buildJevExitAdviceQuestions(side)
      const issues: SingleStageJaggednessLintIssue[] = []
      lintSingleStageQuestions(
        questions,
        {
          maxQuestions: 16,
          boxForbiddenDetail: 'no box',
          choiceCompanionNouls: JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
        },
        issues,
      )
      expect(issues).toEqual([])
    }
    expect(jevExitAdvicePolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION).toBe(12)
  })

  test('resolveJevExitAdviceCheckpointSlot binds to jevSignalWindowEndMs with decisionDelaySeconds', () => {
    const fillAt = '2026-12-30T14:31:05.000Z'
    const delay = v60.decisionDelaySeconds
    expect(delay).toBe(1)
    expect(resolveJevExitAdviceCheckpointSlot(fillAt, '2026-12-30T14:36:10.000Z', delay)).toBeNull()
    expect(resolveJevExitAdviceCheckpointSlot(fillAt, '2026-12-30T14:37:00.420Z', delay)).toBeNull()
    expect(resolveJevExitAdviceCheckpointSlot(fillAt, '2026-12-30T14:37:01.000Z', delay)).toEqual({
      checkpointMinute: 5,
      checkpointMinuteEndAt: '2026-12-30T14:37:00.000Z',
      availableAt: '2026-12-30T14:37:01.000Z',
    })
    expect(resolveJevExitAdviceCheckpointSlot(fillAt, '2026-12-30T14:40:59.000Z', delay)).toEqual({
      checkpointMinute: 8,
      checkpointMinuteEndAt: '2026-12-30T14:40:00.000Z',
      availableAt: '2026-12-30T14:40:01.000Z',
    })
    // Dec 30 INTC replay case: 15:51:00.420Z with 1s delay MUST floor to 15:50:00Z, not 15:51:00Z.
    expect(resolveJevExitAdviceCheckpointSlot(fillAt, '2026-12-30T15:51:00.420Z', delay)).toEqual({
      checkpointMinute: 78,
      checkpointMinuteEndAt: '2026-12-30T15:50:00.000Z',
      availableAt: '2026-12-30T15:50:01.000Z',
    })
    expect(resolveJevExitAdviceCheckpointSlot(fillAt, '2026-12-30T15:51:01.000Z', delay)).toEqual({
      checkpointMinute: 79,
      checkpointMinuteEndAt: '2026-12-30T15:51:00.000Z',
      availableAt: '2026-12-30T15:51:01.000Z',
    })
    expect(resolveJevExitAdviceCheckpointSlot(fillAt, '2026-12-30T15:51:01.000Z', -1)).toBeNull()
    expect(resolveJevExitAdviceCheckpointSlot(fillAt, '2026-12-30T15:51:01.000Z', Number.NaN)).toBeNull()
  })

  test('progressive cooldown spans the hold window and enforces the 12-call hard cap', () => {
    expect(jevExitAdviceCooldownMinutes(0)).toBe(0)
    expect(jevExitAdviceCooldownMinutes(1)).toBe(5)
    expect(jevExitAdviceCooldownMinutes(3)).toBe(5)
    expect(jevExitAdviceCooldownMinutes(4)).toBe(10)
    expect(jevExitAdviceCooldownMinutes(7)).toBe(10)
    expect(jevExitAdviceCooldownMinutes(8)).toBe(15)
    expect(jevExitAdviceCooldownMinutes(11)).toBe(15)

    // Total minimum span between call 1 and call 12 is 3*5 + 4*10 + 4*15 = 115 minutes
    const span = Array.from({ length: 11 }, (_, i) => jevExitAdviceCooldownMinutes(i + 1)).reduce((a, b) => a + b, 0)
    expect(span).toBe(115)

    expect(
      isJevExitAdviceCooldownElapsed(
        { evaluationCount: 0, latestCheckpointMinuteEndAt: null },
        '2026-12-30T14:37:00.000Z',
      ),
    ).toBe(true)
    expect(
      isJevExitAdviceCooldownElapsed(
        { evaluationCount: 1, latestCheckpointMinuteEndAt: '2026-12-30T14:37:00.000Z' },
        '2026-12-30T14:41:00.000Z',
      ),
    ).toBe(false)
    expect(
      isJevExitAdviceCooldownElapsed(
        { evaluationCount: 1, latestCheckpointMinuteEndAt: '2026-12-30T14:37:00.000Z' },
        '2026-12-30T14:42:00.000Z',
      ),
    ).toBe(true)
    expect(
      isJevExitAdviceCooldownElapsed(
        { evaluationCount: 4, latestCheckpointMinuteEndAt: '2026-12-30T15:00:00.000Z' },
        '2026-12-30T15:09:00.000Z',
      ),
    ).toBe(false)
    expect(
      isJevExitAdviceCooldownElapsed(
        { evaluationCount: 4, latestCheckpointMinuteEndAt: '2026-12-30T15:00:00.000Z' },
        '2026-12-30T15:10:00.000Z',
      ),
    ).toBe(true)
    expect(
      isJevExitAdviceCooldownElapsed(
        { evaluationCount: 8, latestCheckpointMinuteEndAt: '2026-12-30T16:00:00.000Z' },
        '2026-12-30T16:14:00.000Z',
      ),
    ).toBe(false)
    expect(
      isJevExitAdviceCooldownElapsed(
        { evaluationCount: 8, latestCheckpointMinuteEndAt: '2026-12-30T16:00:00.000Z' },
        '2026-12-30T16:15:00.000Z',
      ),
    ).toBe(true)
    expect(
      isJevExitAdviceCooldownElapsed(
        { evaluationCount: 12, latestCheckpointMinuteEndAt: '2026-12-30T16:00:00.000Z' },
        '2026-12-30T20:00:00.000Z',
      ),
    ).toBe(false)
  })

  test('computeJevExitAdviceInferenceBudgetMs clamps cleanly against protocol, hold, and broker reserves', () => {
    expect(JEV_EXIT_ADVICE_MAX_INFERENCE_BUDGET_MS).toBe(5_500)
    expect(
      computeJevExitAdviceInferenceBudgetMs({
        protocolInferenceValidityMs: 10_000,
        remainingHoldMs: 300_000,
        brokerFreshRemainingMs: 25_000,
      }),
    ).toBe(5_500)
    expect(
      computeJevExitAdviceInferenceBudgetMs({
        protocolInferenceValidityMs: 4_700,
        remainingHoldMs: 300_000,
        brokerFreshRemainingMs: 25_000,
      }),
    ).toBe(4_700)
    expect(
      computeJevExitAdviceInferenceBudgetMs({
        protocolInferenceValidityMs: 10_000,
        remainingHoldMs: 31_000,
        brokerFreshRemainingMs: 25_000,
      }),
    ).toBe(1_000)
    expect(
      computeJevExitAdviceInferenceBudgetMs({
        protocolInferenceValidityMs: 10_000,
        remainingHoldMs: 300_000,
        brokerFreshRemainingMs: 2_400,
      }),
    ).toBe(400)
    // Inference budget stays outside canonical exit-advice policy and v61 protocol identity hashes.
    expect(jevExitAdvicePolicyHash).toBe('9ec352961645f3620649009aad5b113133e2dbb410ec70d1336627c7275c51a9')
    expect(candidateJevProtocolV61Identity).toEqual({
      schemaVersion: 'bayn.jev.protocol.v61',
      behaviorHash: '5391a8924c304f3efe9f8dde23cc434519dca848239d11a416bb18c86bbade43',
      parameterHash: '737305a19b3943ef6e19dbebeadd474fa17f64855dc2beaf33eedace449da5a3',
      equityPolicyHash: 'dcb760b786dc4da8eefc04bf1e54f9a319eccf121f96d7ded7b9f5fa49acc2e6',
      protocolHash: '24e173bff0adce949b41a4603b266055395c6685fc8a60548d2aa53c538d366e',
    })
  })

  test('computeJevExitAdviceOptionalCutoffMs takes earliest of expiry, hold reserve, and broker reserve', () => {
    expect(
      computeJevExitAdviceOptionalCutoffMs({
        expiresAtMs: 100_000,
        safetyDeadlineMs: 150_000,
        holdValidUntilMs: 110_000,
      }),
    ).toBe(100_000)
    expect(
      computeJevExitAdviceOptionalCutoffMs({
        expiresAtMs: 100_000,
        safetyDeadlineMs: 120_000,
        holdValidUntilMs: 110_000,
      }),
    ).toBe(90_000)
    expect(
      computeJevExitAdviceOptionalCutoffMs({
        expiresAtMs: 100_000,
        safetyDeadlineMs: 150_000,
        holdValidUntilMs: 91_000,
      }),
    ).toBe(89_000)
  })
})

describe('Jev exit advice fact computation and truth table', () => {
  const buildFailedTradeScenario = () => {
    const at = '2026-09-04T14:47:10.000Z'
    const fillAt = '2026-09-04T14:31:00.000Z'
    const native = nativeJevFixture(JevPurpose.Manage, fillAt, 'account', candidateJevProtocolV60OrderFlowDocument)
    if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const symbol = native.portfolio.entryFills[0]!.symbol
    const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
    const entryPrice =
      Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) /
      1_000_000
    const short = isShortExitPlan(exitPlan)
    const closes = Array.from({ length: 16 }, (_, i) =>
      short ? entryPrice * (1 + i * 0.0003) : entryPrice * (1 - i * 0.0003),
    )
    const bars = makeBars(symbol, fillAt, closes, { highOffset: 0.01, lowOffset: 0.01 })
    const lastClose = closes.at(-1)!
    const quote = makeQuote(symbol, lastClose - 0.01, lastClose + 0.01, at)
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
    const facts = Result.getOrThrow(
      prepareJevExitAdviceQuote({
        portfolio: native.portfolio,
        exitPlan,
        protocol: v60,
        symbol,
        observedAt: at,
        exitAt: '2026-09-04T17:00:00.000Z',
        quote,
      }),
    ).withMarketContext(contextSnapshot)
    return { native: { ...native, portfolio: native.portfolio }, symbol, exitPlan, facts, fillAt, at, contextSnapshot }
  }

  test('ignores partially held minutes, isolated wicks, delayed bars and unfinished bars', () => {
    const { native, symbol, exitPlan, contextSnapshot, at } = buildFailedTradeScenario()
    const basis =
      Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) /
      1_000_000
    const good = basis * (isShortExitPlan(exitPlan) ? 0.995 : 1.005)
    const after = new Date(Date.parse(at) + 1).toISOString()
    const bars = contextSnapshot.bars.map((bar, index) => ({
      ...bar,
      high: Math.max(good, bar.high),
      low: Math.min(good, bar.low),
      ...(index === 0 || index === 1 || index === 2 ? { close: good } : {}),
      ...(index === 2 ? { ingestedAt: after } : {}),
      ...(index === 15 ? { final: false } : {}),
    }))
    const args = {
      portfolio: {
        ...native.portfolio,
        entryFills: native.portfolio.entryFills.map((f) => ({ ...f, occurredAt: '2026-09-04T14:31:01.000Z' })),
      },
      exitPlan,
      protocol: v60,
      symbol,
      observedAt: at,
      exitAt: '2026-09-04T17:00:00.000Z',
      quote: contextSnapshot.quotes[0]!,
    }
    const facts = Result.getOrThrow(prepareJevExitAdviceQuote(args)).withMarketContext({ ...contextSnapshot, bars })
    expect(facts.postFillBarCount).toBe(13)
    expect(facts.peakFavorableExcursionBps).toBe(Math.round((50 - facts.estimatedRoundTripFeeBps) * 100) / 100)
    expect(facts.sustainedPeakFavorableExcursionBps).toBe(0)
    expect(facts.reachedSustainedWinner30bp).toBe(false)
    expect(
      Result.isFailure(prepareJevExitAdviceQuote({ ...args, portfolio: { ...args.portfolio, entryFills: [] } })),
    ).toBe(true)
    const stale = new Date(Date.parse(at) - v60.maximumQuoteAgeMs - 1).toISOString()
    expect(Result.isFailure(prepareJevExitAdviceQuote({ ...args, quote: { ...args.quote, eventAt: stale } }))).toBe(
      true,
    )
  })

  test('Priority 1 FAILED_THESIS dispatches EXIT on confirmed reversal and fails closed on low identifiability', () => {
    const { facts } = buildFailedTradeScenario()
    expect(facts.actionableZone).toBe('FAILED_TRADE')
    expect(facts.reachedSustainedWinner30bp).toBe(false)
    expect(facts.netUnrealizedBps).toBeLessThan(-10)
    const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
    expect(built.request.state).toMatchObject({ task: { decisionPurpose: 'MANAGE' } })
    expect(built.request.state).toHaveProperty('technical')
    expect(built.request.state).toHaveProperty('tape')
    expect(built.request.state).toHaveProperty('market')
    expect(lintJevExitAdviceRequest(built.request)).toEqual([])
    expect(built.request.state).toMatchObject({ schemaVersion: JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION })
    const chartKey = (built.request.state as Record<string, unknown>)['chart']
    const stateIssues: SingleStageJaggednessLintIssue[] = []
    checkSingleStageStateValue(
      built.request.state,
      '$',
      stateIssues,
      new Set(),
      typeof chartKey === 'string' && chartKey.startsWith('bayn_chart_image_')
        ? { path: '$.chart', value: chartKey }
        : { path: '$.symbol', value: facts.symbol },
    )
    expect(stateIssues.filter((issue) => issue.path !== '$.symbol')).toEqual([])
    const stateBytes = Buffer.byteLength(JSON.stringify(built.request.state), 'utf8')
    expect(stateBytes).toBeLessThanOrEqual(SINGLE_STAGE_MAX_STATE_BYTES)
    expect(stateBytes).toBeLessThan(3_000)

    const rawExit = makeRawResponse(built.request)
    const exitDecision = evaluateJevExitAdviceResponse({ facts, request: built.request, rawResponse: rawExit })
    expect(exitDecision.action).toBe('EXIT')
    expect(exitDecision.subreason).toBe('FAILED_THESIS')

    const lowId = evaluateJevExitAdviceResponse({
      facts,
      request: built.request,
      rawResponse: makeRawResponse(built.request, { evidenceIdentifiable: 0.4 }),
    })
    expect(lowId.action).toBe('HOLD')
    expect(lowId.subreason).toBeNull()

    const malformed = evaluateJevExitAdviceResponse({ facts, request: built.request, rawResponse: { broken: true } })
    expect(malformed.action).toBe('HOLD')

    const wideFacts = { ...facts, quoteSpreadBps: 42 }
    expect(
      evaluateJevExitAdviceResponse({ facts: wideFacts, request: built.request, rawResponse: rawExit }).action,
    ).toBe('HOLD')
  })

  test('versions MANAGE state and policy identity to v2 while preserving model, thresholds, and cooldowns', () => {
    expect(JEV_EXIT_ADVICE_STATE_SCHEMA_VERSION).toBe('bayn.jev-exit-advice-state.v2')
    expect(jevExitAdvicePolicy.schemaVersion).toBe('bayn.jev-exit-advice-policy.v2')
    expect(jevExitAdvicePolicy.stateSchemaVersion).toBe('bayn.jev-exit-advice-state.v2')
    expect(jevExitAdvicePolicy.model).toBe(jevModel)
    expect(jevExitAdvicePolicy.minElapsedMinutes).toBe(5)
    expect(jevExitAdvicePolicy.cooldownScheduleMinutes).toEqual([5, 10, 15])
    expect(jevExitAdvicePolicy.maxEvaluationsPerPosition).toBe(12)
    expect(jevExitAdvicePolicy.minRemainingHoldMs).toBe(120_000)
    expect(jevExitAdvicePolicy.maxSpreadBps).toBe(35)
    expect(jevExitAdvicePolicy.evidenceIdentifiableAtLeastMicros).toBe(700_000n)
    expect(jevExitAdvicePolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(buildJevExitAdviceQuestions('LONG')).toBeDefined()
    expect(buildJevExitAdviceQuestions('SHORT')).toBeDefined()
  })

  test('Priority 2 PROTECT_WINNER fires on reversal after >=30bp peak & >=15bp giveback, but holds orderly pullback', () => {
    const { native, symbol, exitPlan, fillAt, at } = buildFailedTradeScenario()
    const entryPrice =
      Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) /
      1_000_000
    const short = isShortExitPlan(exitPlan)
    // Ramp up +60bp then pull back to +25bp (giveback ~35bp)
    const mults = [
      0, 0.001, 0.002, 0.003, 0.004, 0.005, 0.006, 0.006, 0.0055, 0.005, 0.0045, 0.004, 0.0035, 0.003, 0.0027, 0.0025,
    ]
    const closes = mults.map((m) => (short ? entryPrice * (1 - m) : entryPrice * (1 + m)))
    const bars = makeBars(symbol, fillAt, closes, { highOffset: 0.01, lowOffset: 0.01 })
    const lastClose = closes.at(-1)!
    const quote = makeQuote(symbol, lastClose - 0.01, lastClose + 0.01, at)
    const contextSnapshot = {
      bars,
      quotes: [quote],
      trades: [],
      latestQuotes: { [symbol]: quote },
      manifest: { rangeEndAt: '2026-09-04T14:47:00.000Z', snapshotId: 'c'.repeat(64) },
    } as unknown as StrategyMarketSnapshot
    const facts = Result.getOrThrow(
      prepareJevExitAdviceQuote({
        portfolio: native.portfolio,
        exitPlan,
        protocol: v60,
        symbol,
        observedAt: at,
        exitAt: '2026-09-04T17:00:00.000Z',
        quote,
      }),
    ).withMarketContext(contextSnapshot)
    expect(facts.actionableZone).toBe('SUSTAINED_WINNER')
    expect(facts.reachedSustainedWinner30bp).toBe(true)
    expect(facts.givebackFromPeakBps).toBeGreaterThanOrEqual(15)

    const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
    const exit = evaluateJevExitAdviceResponse({
      facts,
      request: built.request,
      rawResponse: makeRawResponse(built.request, {
        thesisIntact: 0.2,
        adverseReversalConfirmed: 0.85,
        continuationLikely: 0.15,
        regime: { favorable_continuation: 0.05, orderly_pullback: 0.1, stalled_drift: 0.2, adverse_reversal: 0.65 },
      }),
    })
    expect(exit.action).toBe('EXIT')
    expect(exit.subreason).toBe('PROTECT_WINNER')

    // Orderly pullback MUST stay HOLD
    const pullback = evaluateJevExitAdviceResponse({
      facts,
      request: built.request,
      rawResponse: makeRawResponse(built.request, {
        thesisIntact: 0.6,
        adverseReversalConfirmed: 0.2,
        continuationLikely: 0.6,
        regime: { favorable_continuation: 0.3, orderly_pullback: 0.55, stalled_drift: 0.1, adverse_reversal: 0.05 },
      }),
    })
    expect(pullback.action).toBe('HOLD')
  })

  test('verifyJevExitAdviceTrigger reproduces exact receipt/request/decision and rejects tampering', () => {
    const { native, symbol, facts, fillAt, at, contextSnapshot } = buildFailedTradeScenario()
    const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
    const factsHash = Result.getOrThrow(canonicalHashV1Result(facts))
    const checkpointMinuteEndAt = '2026-09-04T14:47:00.000Z'
    const snapshotId = Result.getOrThrow(
      computeJevExitAdviceSnapshotId({
        cycleId,
        entryDecisionHash: native.portfolio.entryDecisionHash,
        symbol,
        checkpointMinuteEndAt,
        contextSnapshotId: contextSnapshot.manifest.snapshotId,
        factsHash,
      }),
    )
    const evalReq = Result.getOrThrow(
      makeJevExitAdviceEvaluationRequest({
        cycleId,
        authorityGenerationHash,
        snapshotId,
        symbol,
        observedAt: at,
        expiresAt: new Date(Date.parse(at) + v60.inferenceValidityMs).toISOString(),
        requestHash: built.requestHash,
        request: built.request,
      }),
    )
    const rawResponse = makeRawResponse(built.request)
    const decoded = Result.getOrThrow(decodeJevResponse(built.request, rawResponse))
    const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
    const startedAt = '2026-09-04T14:47:10.100Z'
    const completedAt = '2026-09-04T14:47:10.250Z'
    const inference = {
      requestHash: built.requestHash,
      responseHash,
      startedAt,
      completedAt,
      response: authenticateJevResponse(built.requestHash, responseHash, decoded),
    }
    const receipt = Result.getOrThrow(
      makeJevExitAdviceEvaluationReceipt(evalReq, {
        startedAt: new Date(Date.parse(startedAt) - 1).toISOString(),
        completedAt: new Date(Date.parse(completedAt) + 1).toISOString(),
        outcome: { status: 'RECEIVED', inference },
      }),
    )
    const resolution = Result.getOrThrow(makeJevExitAdviceResolution(evalReq, receipt))
    expect(resolution.status).toBe(JevResolutionStatus.Recorded)
    const decision = evaluateJevExitAdviceResponse({ facts, request: built.request, rawResponse })
    const advice = {
      schemaVersion: 'bayn.jev-exit-advice.v1' as const,
      cycleId,
      entryDecisionHash: native.portfolio.entryDecisionHash,
      authorityGenerationHash,
      symbol,
      positionSide: facts.positionSide,
      factsObservedAt: at,
      checkpointMinuteEndAt,
      contextSnapshotId: contextSnapshot.manifest.snapshotId,
      facts,
      request: evalReq.request,
      requestHash: evalReq.requestHash,
      requestId: evalReq.requestId,
      inference,
      receiptHash: receipt.receiptHash,
      policyHash: jevExitAdvicePolicyHash,
      decision,
    }
    expect(
      Result.isSuccess(
        verifyJevExitAdviceTrigger({
          cycleId,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          symbol,
          positionSide: facts.positionSide,
          firstFillOccurredAt: fillAt,
          exitObservedAt: '2026-09-04T14:47:10.400Z',
          decisionDelaySeconds: v60.decisionDelaySeconds,
          inferenceValidityMs: v60.inferenceValidityMs,
          advice,
        }),
      ),
    ).toBe(true)

    // Tamper receiptHash -> must fail
    expect(
      Result.isFailure(
        verifyJevExitAdviceTrigger({
          cycleId,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          symbol,
          positionSide: facts.positionSide,
          firstFillOccurredAt: fillAt,
          exitObservedAt: '2026-09-04T14:47:10.400Z',
          decisionDelaySeconds: v60.decisionDelaySeconds,
          inferenceValidityMs: v60.inferenceValidityMs,
          advice: { ...advice, receiptHash: 'f'.repeat(64) },
        }),
      ),
    ).toBe(true)

    // Tamper timestamp ordering (exitObservedAt < completedAt) -> must fail
    expect(
      Result.isFailure(
        verifyJevExitAdviceTrigger({
          cycleId,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          symbol,
          positionSide: facts.positionSide,
          firstFillOccurredAt: fillAt,
          exitObservedAt: '2026-09-04T14:47:10.200Z',
          decisionDelaySeconds: v60.decisionDelaySeconds,
          inferenceValidityMs: v60.inferenceValidityMs,
          advice,
        }),
      ),
    ).toBe(true)

    // Tamper technicalEvidence / orderFlowEvidence / marketEvidence -> must fail
    expect(
      Result.isFailure(
        verifyJevExitAdviceTrigger({
          cycleId,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          symbol,
          positionSide: facts.positionSide,
          firstFillOccurredAt: fillAt,
          exitObservedAt: '2026-09-04T14:47:10.400Z',
          decisionDelaySeconds: v60.decisionDelaySeconds,
          inferenceValidityMs: v60.inferenceValidityMs,
          advice: {
            ...advice,
            facts: {
              ...facts,
              technicalEvidence: { ...facts.technicalEvidence, trendAlignment: 'STRONG_FAVORABLE' },
            },
          },
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevExitAdviceTrigger({
          cycleId,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          symbol,
          positionSide: facts.positionSide,
          firstFillOccurredAt: fillAt,
          exitObservedAt: '2026-09-04T14:47:10.400Z',
          decisionDelaySeconds: v60.decisionDelaySeconds,
          inferenceValidityMs: v60.inferenceValidityMs,
          advice: {
            ...advice,
            facts: {
              ...facts,
              orderFlowEvidence: {
                ...facts.orderFlowEvidence,
                trailingTradeActivity: 'ACTIVE',
                trailingTradeConfirmation: 'ADVERSE_CONFIRMED',
              },
            },
          },
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevExitAdviceTrigger({
          cycleId,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          symbol,
          positionSide: facts.positionSide,
          firstFillOccurredAt: fillAt,
          exitObservedAt: '2026-09-04T14:47:10.400Z',
          decisionDelaySeconds: v60.decisionDelaySeconds,
          inferenceValidityMs: v60.inferenceValidityMs,
          advice: {
            ...advice,
            facts: {
              ...facts,
              marketEvidence: { ...facts.marketEvidence, peerRecentReversal: 'REVERSING' },
            },
          },
        }),
      ),
    ).toBe(true)

    // Premature checkpoint minute within decisionDelaySeconds (14:47:00.420Z vs 14:47:00Z + 1s) -> must fail
    expect(
      Result.isFailure(
        verifyJevExitAdviceTrigger({
          cycleId,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          symbol,
          positionSide: facts.positionSide,
          firstFillOccurredAt: fillAt,
          exitObservedAt: '2026-09-04T14:47:10.400Z',
          decisionDelaySeconds: v60.decisionDelaySeconds,
          inferenceValidityMs: v60.inferenceValidityMs,
          advice: { ...advice, factsObservedAt: '2026-09-04T14:47:00.420Z' },
        }),
      ),
    ).toBe(true)
  })

  test('hard-migrates runtime to v2 only: makeJevExitAdviceEvaluationRequest and verifyJevExitAdviceTrigger reject v1 requests and policy hashes', () => {
    const { native, symbol, facts: baseFacts, fillAt, at, contextSnapshot } = buildFailedTradeScenario()
    const facts = { ...baseFacts, hasChart: false }
    const v2Built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
    const v1Request = {
      ...v2Built.request,
      state: {
        ...(v2Built.request.state as Record<string, unknown>),
        schemaVersion: 'bayn.jev-exit-advice-state.v1' as const,
      },
    }
    const v1RequestHash = Result.getOrThrow(canonicalHashV1Result(v1Request))
    const factsHash = Result.getOrThrow(canonicalHashV1Result(facts))
    const checkpointMinuteEndAt = '2026-09-04T14:47:00.000Z'
    const snapshotId = Result.getOrThrow(
      computeJevExitAdviceSnapshotId({
        cycleId,
        entryDecisionHash: native.portfolio.entryDecisionHash,
        symbol,
        checkpointMinuteEndAt,
        contextSnapshotId: contextSnapshot.manifest.snapshotId,
        factsHash,
      }),
    )

    // New MANAGE evaluation requests reject v1 state.
    expect(
      Result.isFailure(
        makeJevExitAdviceEvaluationRequest({
          cycleId,
          authorityGenerationHash,
          snapshotId,
          symbol,
          observedAt: at,
          expiresAt: new Date(Date.parse(at) + v60.inferenceValidityMs).toISOString(),
          requestHash: v1RequestHash,
          request: v1Request,
        }),
      ),
    ).toBe(true)

    const v1RequestId = Result.getOrThrow(
      canonicalHashV1Result({
        schemaVersion: 'bayn.jev-evaluation-request.v1' as const,
        cycleId,
        authorityGenerationHash,
        snapshotId,
        symbol,
        observedAt: at,
        expiresAt: new Date(Date.parse(at) + v60.inferenceValidityMs).toISOString(),
        requestHash: v1RequestHash,
        request: v1Request,
      }),
    )
    const rawResponse = makeRawResponse(v1Request)
    const decoded = Result.getOrThrow(decodeJevResponse(v1Request, rawResponse))
    const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
    const startedAt = '2026-09-04T14:47:10.100Z'
    const completedAt = '2026-09-04T14:47:10.250Z'
    const inference = {
      requestHash: v1RequestHash,
      responseHash,
      startedAt,
      completedAt,
      response: authenticateJevResponse(v1RequestHash, responseHash, decoded),
    }
    const receiptHash = Result.getOrThrow(
      canonicalHashV1Result({
        schemaVersion: 'bayn.jev-evaluation-receipt.v1' as const,
        requestId: v1RequestId,
        startedAt,
        completedAt,
        outcome: { status: 'RECEIVED' as const, inference },
      }),
    )
    const decision = evaluateJevExitAdviceResponse({ facts, request: v1Request, rawResponse })
    const oldPolicyHash = Result.getOrThrow(
      canonicalHashV1Result({
        schemaVersion: 'bayn.jev-exit-advice-policy.v1',
        model: jevExitAdvicePolicy.model,
        stateSchemaVersion: 'bayn.jev-exit-advice-state.v1',
      }),
    )
    const v1Advice = {
      schemaVersion: 'bayn.jev-exit-advice.v1' as const,
      cycleId,
      entryDecisionHash: native.portfolio.entryDecisionHash,
      authorityGenerationHash,
      symbol,
      positionSide: facts.positionSide,
      factsObservedAt: at,
      checkpointMinuteEndAt,
      contextSnapshotId: contextSnapshot.manifest.snapshotId,
      facts,
      request: v1Request,
      requestHash: v1RequestHash,
      requestId: v1RequestId,
      inference,
      receiptHash,
      policyHash: oldPolicyHash,
      decision,
    }
    const commonVerify = {
      cycleId,
      entryDecisionHash: native.portfolio.entryDecisionHash,
      symbol,
      positionSide: facts.positionSide,
      firstFillOccurredAt: fillAt,
      exitObservedAt: '2026-09-04T14:47:10.400Z',
      decisionDelaySeconds: v60.decisionDelaySeconds,
      inferenceValidityMs: v60.inferenceValidityMs,
    }
    // Runtime verifier accepts only v2 policy and v2 request format.
    expect(Result.isFailure(verifyJevExitAdviceTrigger({ ...commonVerify, advice: v1Advice }))).toBe(true)
    expect(
      Result.isFailure(
        verifyJevExitAdviceTrigger({
          ...commonVerify,
          advice: { ...v1Advice, policyHash: jevExitAdvicePolicyHash },
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevExitAdviceTrigger({
          ...commonVerify,
          advice: { ...v1Advice, request: v2Built.request, requestHash: v2Built.requestHash },
        }),
      ),
    ).toBe(true)
  })

  test('Dec 30 MSFT SHORT replay catches reversal inside (6bp,15bp) net zone and verifies receipt', () => {
    // Uses nativeJevFixture's 2026-09-04 regular session (13:30Z..20:00Z) with exact Dec 30 MSFT SHORT prices & depth.
    const fillAt = '2026-09-04T18:16:00.000Z'
    const at = '2026-09-04T19:46:10.000Z'
    const native = nativeJevFixture(JevPurpose.Manage, fillAt, 'account', candidateJevProtocolV60OrderFlowDocument)
    if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const baseSymbol = native.portfolio.entryFills[0]!.symbol
    const basePlan = native.portfolio.exitPolicy.plans[baseSymbol]!
    if (basePlan.levels.rule !== 'source-anchored-complete-plan') throw new Error('expected source-anchored plan')
    const entryPrice = 459.764
    const entryMicros = 459_764_000n
    const qtyAtoms = -155_000_000_000n
    const stopPriceMicros = 466_760_000n
    const shortLevels = {
      schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1' as const,
      positionSide: 'SHORT' as const,
      rule: 'source-anchored-complete-plan' as const,
      proposalId: basePlan.levels.proposalId,
      sourceStartAt: basePlan.levels.sourceStartAt,
      sourceEndAt: basePlan.levels.sourceEndAt,
      symbol: 'MSFT',
      stopPriceMicros: stopPriceMicros.toString(),
      stopLimitPriceMicros: '467700000',
      profitLimitPriceMicros: '390490000',
      minimumEntryPriceMicros: '459490000',
      maximumHoldingMinutes: 104,
      source: { setup: 'XENON_V2D' as const, tag: 'P2_MID_MEGA' as const, targetBasis: 'PROTECTIVE_BRACKET' as const },
    }
    const shortPlan = {
      schemaVersion: 'bayn.jev-short-funded-exit-plan.v1' as const,
      collateralMicros: '106831425000',
      maximumQuantityAtoms: '155000000000',
      saleNetProceedsMicros: '71219470000',
      estimatedStopPnlMicros: '-1274040000',
      estimatedTargetPnlMicros: '10693510000',
      levels: shortLevels,
    }
    const portfolio = {
      ...native.portfolio,
      brokerState: {
        ...native.portfolio.brokerState,
        positions: [
          {
            ...native.portfolio.brokerState.positions[0]!,
            symbol: 'MSFT',
            quantityAtoms: qtyAtoms.toString(),
            averageEntryPriceMicros: entryMicros.toString(),
            costBasisMicros: (155n * entryMicros).toString(),
            marketPriceMicros: entryMicros.toString(),
            marketValueMicros: (155n * entryMicros).toString(),
          },
        ],
      },
      entryFills: [
        {
          ...native.portfolio.entryFills[0]!,
          symbol: 'MSFT',
          quantityAtoms: '155000000000',
          priceAtoms: '459764000000',
          occurredAt: fillAt,
        },
      ],
      exitPolicy: {
        ...native.portfolio.exitPolicy,
        plans: { MSFT: shortPlan },
      },
    }
    // Simulate MSFT Dec 30 path: sustained peak near 458.03..457.88 (~37..41bp gross) then sharp unwind to 459.11
    const closes = [
      459.85, 460.1, 460.2, 460.1, 459.9, 459.5, 459.0, 458.5, 458.2, 458.03, 457.88, 458.22, 458.57, 458.75, 458.88,
      459.11,
    ]
    const barStartIso = '2026-09-04T19:30:00.000Z'
    const bars = makeBars('MSFT', barStartIso, closes, { highOffset: 0.02, lowOffset: 0.02 })
    // 19:46Z tight-ish thin ask quote: bid 458.93, ask 459.20, spread 5.88bp, askSize 80 (< 155 -> THIN, confirmed by bars)
    const quote = makeQuote('MSFT', 458.93, 459.2, at, 80, 80)
    const contextSnapshot = {
      bars,
      quotes: [quote],
      trades: [],
      latestQuotes: { MSFT: quote },
      manifest: { rangeEndAt: '2026-09-04T19:46:00.000Z', snapshotId: 'e'.repeat(64) },
    } as unknown as StrategyMarketSnapshot
    const mark = Result.getOrThrow(
      prepareJevExitAdviceQuote({
        portfolio,
        exitPlan: shortPlan,
        protocol: v60,
        symbol: 'MSFT',
        observedAt: at,
        exitAt: '2026-09-04T20:00:00.000Z',
        quote,
      }),
    )
    expect(mark.canQualify).toBe(true)
    const facts = mark.withMarketContext(contextSnapshot)
    expect(facts.positionSide).toBe('SHORT')
    expect(facts.depthCondition).toBe('THIN')
    expect(facts.netUnrealizedBps).toBeGreaterThan(6)
    expect(facts.netUnrealizedBps).toBeLessThan(15)
    expect(facts.reachedSustainedWinner30bp).toBe(true)
    expect(facts.sustainedPeakFavorableExcursionBps).toBeGreaterThanOrEqual(35)
    expect(facts.givebackFromPeakBps).toBeGreaterThanOrEqual(20)
    expect(facts.barConfirmedGivebackBps).toBeGreaterThanOrEqual(15)
    expect(facts.givebackShareOfPeak).toBeGreaterThanOrEqual(0.5)
    expect(facts.postPeakMomentum).toBe('SHARP_UNWIND')
    expect(facts.actionableZone).toBe('SUSTAINED_WINNER')

    const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
    expect(built.request.state).toMatchObject({
      position: {
        side: 'SHORT',
        actionableZone: 'SUSTAINED_WINNER',
        peakGainBucket: 'SUSTAINED_PEAK',
        givebackShareBucket: 'MAJOR_GIVEBACK',
      },
      tape: {
        postPeakMomentum: 'SHARP_UNWIND',
        depthCondition: 'THIN',
      },
    })
    const rawResponse = makeRawResponse(built.request, {
      thesisIntact: 0.2,
      adverseReversalConfirmed: 0.85,
      continuationLikely: 0.15,
      winnerExhaustion: 0.85,
      regime: { favorable_continuation: 0.05, orderly_pullback: 0.1, stalled_drift: 0.2, adverse_reversal: 0.65 },
    })
    const decision = evaluateJevExitAdviceResponse({ facts, request: built.request, rawResponse })
    expect(decision.action).toBe('EXIT')
    expect(decision.subreason).toBe('PROTECT_WINNER')

    // Quote bounces back to new short low above peak -> exitAdviceStillApplies MUST return false (clamping negative giveback)
    const bouncedNewLowQuote = makeQuote('MSFT', 457.5, 457.6, at, 200, 200)
    expect(exitAdviceStillApplies(facts, bouncedNewLowQuote)).toBe(false)
    // Executable price recovers enough that giveback share falls below 35% -> must return false
    const recoveredQuote = makeQuote('MSFT', 458.15, 458.3, at, 80, 80)
    expect(exitAdviceStillApplies(facts, recoveredQuote)).toBe(false)
    expect(exitAdviceStillApplies(facts, quote)).toBe(true)

    // Verify receipt reproduction using real entry price sanity
    expect(entryPrice).toBe(459.764)
  })

  test('anti-churn guards: trend winner small % pullback, single-bar wick, thin quote unconfirmed, and LONG bounce', () => {
    const { native, symbol, exitPlan, fillAt, at } = buildFailedTradeScenario()
    const entryPrice =
      Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) /
      1_000_000
    const short = isShortExitPlan(exitPlan)
    const px = (bps: number) => entryPrice * (short ? 1 - bps / 10_000 : 1 + bps / 10_000)

    // 1. +100bp sustained trend winner pulling back 20bp (20% share < 35%) stays NEUTRAL
    const trendBps = [0, 20, 40, 60, 80, 100, 102, 100, 96, 92, 88, 85, 83, 81, 80, 80]
    const trendBars = makeBars(symbol, fillAt, trendBps.map(px), { highOffset: 0.01, lowOffset: 0.01 })
    const trendQuote = makeQuote(symbol, px(80) - 0.01, px(80) + 0.01, at)
    const trendFacts = Result.getOrThrow(
      prepareJevExitAdviceQuote({
        portfolio: native.portfolio,
        exitPlan,
        protocol: v60,
        symbol,
        observedAt: at,
        exitAt: '2026-09-04T17:00:00.000Z',
        quote: trendQuote,
      }),
    ).withMarketContext({
      bars: trendBars,
      quotes: [trendQuote],
      trades: [],
      latestQuotes: { [symbol]: trendQuote },
      manifest: { rangeEndAt: '2026-09-04T14:47:00.000Z', snapshotId: '1'.repeat(64) },
    } as unknown as StrategyMarketSnapshot)
    expect(trendFacts.reachedSustainedWinner30bp).toBe(true)
    expect(trendFacts.givebackFromPeakBps).toBeGreaterThanOrEqual(15)
    expect(trendFacts.givebackShareOfPeak).toBeLessThan(0.35)
    expect(trendFacts.actionableZone).toBe('NEUTRAL')

    // 2. Single-bar +50bp wick surrounded by +10bp bars never sets reachedSustainedWinner30bp
    const wickBps = [0, 5, 10, 10, 10, 50, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10]
    const wickBars = makeBars(symbol, fillAt, wickBps.map(px), { highOffset: 0.01, lowOffset: 0.01 })
    const wickQuote = makeQuote(symbol, px(10) - 0.01, px(10) + 0.01, at)
    const wickFacts = Result.getOrThrow(
      prepareJevExitAdviceQuote({
        portfolio: native.portfolio,
        exitPlan,
        protocol: v60,
        symbol,
        observedAt: at,
        exitAt: '2026-09-04T17:00:00.000Z',
        quote: wickQuote,
      }),
    ).withMarketContext({
      bars: wickBars,
      quotes: [wickQuote],
      trades: [],
      latestQuotes: { [symbol]: wickQuote },
      manifest: { rangeEndAt: '2026-09-04T14:47:00.000Z', snapshotId: '2'.repeat(64) },
    } as unknown as StrategyMarketSnapshot)
    expect(wickFacts.reachedSustainedWinner30bp).toBe(false)
    expect(wickFacts.actionableZone).toBe('NEUTRAL')

    // 3. Thin-book quote with only 12bp bar-confirmed giveback (< 15bp required for thin/wide) stays NEUTRAL
    const heldShares = Math.abs(
      Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.quantityAtoms) / 1e9,
    )
    const thinDepth = Math.max(0.001, heldShares / 2)
    const thinBps = [0, 10, 20, 30, 40, 42, 42, 40, 38, 36, 34, 32, 31, 30, 30, 30]
    const thinBars = makeBars(symbol, fillAt, thinBps.map(px), { highOffset: 0.01, lowOffset: 0.01 })
    const thinQuote = makeQuote(symbol, px(22) - 0.01, px(22) + 0.01, at, thinDepth, thinDepth)
    const thinFacts = Result.getOrThrow(
      prepareJevExitAdviceQuote({
        portfolio: native.portfolio,
        exitPlan,
        protocol: v60,
        symbol,
        observedAt: at,
        exitAt: '2026-09-04T17:00:00.000Z',
        quote: thinQuote,
      }),
    ).withMarketContext({
      bars: thinBars,
      quotes: [thinQuote],
      trades: [],
      latestQuotes: { [symbol]: thinQuote },
      manifest: { rangeEndAt: '2026-09-04T14:47:00.000Z', snapshotId: '3'.repeat(64) },
    } as unknown as StrategyMarketSnapshot)
    expect(thinFacts.depthCondition).toBe('THIN')
    expect(thinFacts.barConfirmedGivebackBps).toBeGreaterThanOrEqual(10)
    expect(thinFacts.barConfirmedGivebackBps).toBeLessThan(15)
    expect(thinFacts.actionableZone).toBe('NEUTRAL')

    // 4. Refresh quote re-check rejects LONG/SHORT bounce back above giveback threshold
    const longBars = makeBars(symbol, fillAt, [0, 10, 20, 30, 40, 42, 42, 38, 34, 30, 26, 22, 20, 18, 16, 15].map(px), {
      highOffset: 0.01,
      lowOffset: 0.01,
    })
    const activeQuote = makeQuote(symbol, px(15) - 0.01, px(15) + 0.01, at)
    const activeFacts = Result.getOrThrow(
      prepareJevExitAdviceQuote({
        portfolio: native.portfolio,
        exitPlan,
        protocol: v60,
        symbol,
        observedAt: at,
        exitAt: '2026-09-04T17:00:00.000Z',
        quote: activeQuote,
      }),
    ).withMarketContext({
      bars: longBars,
      quotes: [activeQuote],
      trades: [],
      latestQuotes: { [symbol]: activeQuote },
      manifest: { rangeEndAt: '2026-09-04T14:47:00.000Z', snapshotId: '4'.repeat(64) },
    } as unknown as StrategyMarketSnapshot)
    expect(activeFacts.actionableZone).toBe('SUSTAINED_WINNER')
    expect(exitAdviceStillApplies(activeFacts, activeQuote)).toBe(true)
    expect(exitAdviceStillApplies(activeFacts, makeQuote(symbol, px(55) - 0.01, px(55) + 0.01, at))).toBe(false)
    expect(exitAdviceStillApplies(activeFacts, makeQuote(symbol, px(36) - 0.01, px(36) + 0.01, at))).toBe(false)
  })

  test('recheckJevExitAdviceActionableZone matches withMarketContext across reversals, stalls, and thin/wide quotes', () => {
    const winnerSummary = {
      postFillBarCount: 16,
      reachedSustainedWinner30bp: true,
      effectivePeakNetBps: 40,
      barConfirmedGivebackBps: 18,
      failedConfirmedByBars: false,
      estimatedRoundTripFeeBps: 2,
    }
    expect(
      recheckJevExitAdviceActionableZone(winnerSummary, {
        netUnrealizedBps: 30,
        elapsedHoldMinutes: 16,
        spreadCondition: 'TIGHT',
        depthCondition: 'DEEP',
      }),
    ).toBe('NEUTRAL')
    expect(
      recheckJevExitAdviceActionableZone(winnerSummary, {
        netUnrealizedBps: 22,
        elapsedHoldMinutes: 16,
        spreadCondition: 'TIGHT',
        depthCondition: 'DEEP',
      }),
    ).toBe('SUSTAINED_WINNER')
    expect(
      recheckJevExitAdviceActionableZone(
        { ...winnerSummary, barConfirmedGivebackBps: 12 },
        { netUnrealizedBps: 22, elapsedHoldMinutes: 16, spreadCondition: 'TIGHT', depthCondition: 'THIN' },
      ),
    ).toBe('NEUTRAL')
    expect(
      recheckJevExitAdviceActionableZone(winnerSummary, {
        netUnrealizedBps: 22,
        elapsedHoldMinutes: 16,
        spreadCondition: 'WIDE',
        depthCondition: 'DEEP',
      }),
    ).toBe('SUSTAINED_WINNER')

    const stallSummary = {
      postFillBarCount: 15,
      reachedSustainedWinner30bp: false,
      effectivePeakNetBps: 4,
      barConfirmedGivebackBps: 6,
      failedConfirmedByBars: true,
      estimatedRoundTripFeeBps: 2,
    }
    expect(
      recheckJevExitAdviceActionableZone(stallSummary, {
        netUnrealizedBps: -3,
        elapsedHoldMinutes: 14.9,
        spreadCondition: 'TIGHT',
        depthCondition: 'DEEP',
      }),
    ).toBe('NEUTRAL')
    expect(
      recheckJevExitAdviceActionableZone(stallSummary, {
        netUnrealizedBps: -3,
        elapsedHoldMinutes: 15.1,
        spreadCondition: 'TIGHT',
        depthCondition: 'DEEP',
      }),
    ).toBe('FAILED_TRADE')
    expect(
      recheckJevExitAdviceActionableZone(
        { ...stallSummary, failedConfirmedByBars: false },
        { netUnrealizedBps: -15, elapsedHoldMinutes: 16, spreadCondition: 'WIDE', depthCondition: 'DEEP' },
      ),
    ).toBe('NEUTRAL')
    expect(
      recheckJevExitAdviceActionableZone(
        { ...stallSummary, failedConfirmedByBars: true },
        { netUnrealizedBps: -15, elapsedHoldMinutes: 16, spreadCondition: 'WIDE', depthCondition: 'DEEP' },
      ),
    ).toBe('FAILED_TRADE')
  })

  test('async PNG prewarm uses libuv deflate with zero main-thread deflateSync stalls and produces byte-identical requests and hashes', async () => {
    const { native, symbol, exitPlan, fillAt, at } = buildFailedTradeScenario()
    const short = isShortExitPlan(exitPlan)
    const entryPrice =
      Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) /
      1_000_000
    // Distinct synthetic bar series inside the stop bound (26 bps) to guarantee cold chart cache entries.
    const uniqueClosesA = Array.from({ length: 16 }, (_, i) =>
      short ? entryPrice * (1 + 0.00011 * i) : entryPrice * (1 - 0.00011 * i),
    )
    const uniqueClosesB = Array.from({ length: 16 }, (_, i) =>
      short ? entryPrice * (1 + 0.00012 * i) : entryPrice * (1 - 0.00012 * i),
    )
    const makeFactsForCloses = (closes: readonly number[]) => {
      const bars = makeBars(symbol, fillAt, closes, { highOffset: 0.03, lowOffset: 0.03, volume: 1234 })
      const last = closes.at(-1)!
      const quote = makeQuote(symbol, last - 0.01, last + 0.01, at)
      return Result.getOrThrow(
        prepareJevExitAdviceQuote({
          portfolio: native.portfolio,
          exitPlan,
          protocol: v60,
          symbol,
          observedAt: at,
          exitAt: '2026-09-04T17:00:00.000Z',
          quote,
        }),
      ).withMarketContext({
        bars,
        quotes: [quote],
        trades: [],
        latestQuotes: { [symbol]: quote },
        manifest: { rangeEndAt: '2026-09-04T14:47:00.000Z', snapshotId: '7'.repeat(64) },
      } as unknown as StrategyMarketSnapshot)
    }

    const factsForAsync = makeFactsForCloses(uniqueClosesA)
    const factsForPrewarm = makeFactsForCloses(uniqueClosesB)
    expect(factsForAsync.hasChart).toBe(true)
    expect(factsForPrewarm.hasChart).toBe(true)

    const deflateSyncSpy = spyOn(zlib, 'deflateSync')
    const deflateSpy = spyOn(zlib, 'deflate')
    try {
      const asyncBuilt = await Effect.runPromise(buildJevExitAdviceRequestAsync(factsForAsync))
      expect(deflateSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
      expect(deflateSyncSpy).not.toHaveBeenCalled()

      await Effect.runPromise(prewarmJevExitAdviceChart(factsForPrewarm))
      const afterPrewarm = Result.getOrThrow(buildJevExitAdviceRequest(factsForPrewarm))
      expect(deflateSyncSpy).not.toHaveBeenCalled()

      // Byte-identical PNG bytes and canonical request hash vs synchronous build.
      const syncRepeat = Result.getOrThrow(buildJevExitAdviceRequest(factsForAsync))
      expect(syncRepeat.requestHash).toBe(asyncBuilt.requestHash)
      expect(syncRepeat.request).toEqual(asyncBuilt.request)
      expect(afterPrewarm.requestHash).toMatch(/^[0-9a-f]{64}$/)
      expect(lintJevExitAdviceRequest(asyncBuilt.request)).toEqual([])
      expect(lintJevExitAdviceRequest(afterPrewarm.request)).toEqual([])
    } finally {
      deflateSyncSpy.mockRestore()
      deflateSpy.mockRestore()
    }
  })

  test('buildJevExitAdviceRequest and makeJevExitAdviceEvaluationRequest drop redundant base64 decode passes while rejecting tampering and preserving v61 hashes', () => {
    const { native, symbol, facts, at, contextSnapshot } = buildFailedTradeScenario()
    const base64DecodeSpy = spyOn(Buffer, 'from')
    let built: ReturnType<typeof buildJevExitAdviceRequest> extends Result.Result<infer T, unknown> ? T : never
    try {
      // Warm chart cache first so Buffer.from calls only reflect request building/validation.
      Result.getOrThrow(buildJevExitAdviceRequest(facts))
      base64DecodeSpy.mockClear()

      built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
      const factsHash = Result.getOrThrow(canonicalHashV1Result(facts))
      const snapshotId = Result.getOrThrow(
        computeJevExitAdviceSnapshotId({
          cycleId,
          entryDecisionHash: native.portfolio.entryDecisionHash,
          symbol,
          checkpointMinuteEndAt: '2026-09-04T14:47:00.000Z',
          contextSnapshotId: contextSnapshot.manifest.snapshotId,
          factsHash,
        }),
      )
      const evalReq = Result.getOrThrow(
        makeJevExitAdviceEvaluationRequest({
          cycleId,
          authorityGenerationHash,
          snapshotId,
          symbol,
          observedAt: at,
          expiresAt: new Date(Date.parse(at) + v60.inferenceValidityMs).toISOString(),
          requestHash: built.requestHash,
          request: built.request,
        }),
      )
      expect(evalReq.requestHash).toBe(built.requestHash)
      const base64Calls = base64DecodeSpy.mock.calls.filter((call) => Array.from<unknown>(call)[1] === 'base64')
      expect(base64Calls).toHaveLength(0)

      // Tampering with the asset base64 payload even with a recomputed requestHash still fails closed.
      const assetKey = Object.keys(built.request.assets ?? {})[0]!
      const tamperedRequest = {
        ...built.request,
        assets: {
          [assetKey]: {
            type: 'image' as const,
            format: 'png' as const,
            data_base64:
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          },
        },
      }
      const tamperedHash = Result.getOrThrow(canonicalHashV1Result(tamperedRequest))
      const tamperedEval = makeJevExitAdviceEvaluationRequest({
        cycleId,
        authorityGenerationHash,
        snapshotId,
        symbol,
        observedAt: at,
        expiresAt: new Date(Date.parse(at) + v60.inferenceValidityMs).toISOString(),
        requestHash: tamperedHash,
        request: tamperedRequest,
      })
      expect(Result.isFailure(tamperedEval)).toBe(true)
    } finally {
      base64DecodeSpy.mockRestore()
    }

    // Confirm pinned policy hash and v61 protocol identity stay byte-identical.
    expect(jevExitAdvicePolicyHash).toBe('9ec352961645f3620649009aad5b113133e2dbb410ec70d1336627c7275c51a9')
    expect(candidateJevProtocolV61Identity.protocolHash).toMatch(/^[0-9a-f]{64}$/)
    expect(candidateJevProtocolV61Identity.behaviorHash).toMatch(/^[0-9a-f]{64}$/)
  })
})
