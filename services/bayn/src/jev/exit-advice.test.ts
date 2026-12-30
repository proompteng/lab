import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  buildJevExitAdviceQuestions,
  buildJevExitAdviceRequest,
  prepareJevExitAdviceQuote,
  computeJevExitAdviceInferenceBudgetMs,
  computeJevExitAdviceSnapshotId,
  evaluateJevExitAdviceResponse,
  JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
  JEV_EXIT_ADVICE_MAX_EVALUATIONS_PER_POSITION,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  jevExitAdvicePolicyHash,
  makeJevExitAdviceEvaluationReceipt,
  makeJevExitAdviceEvaluationRequest,
  makeJevExitAdviceResolution,
  resolveJevExitAdviceCheckpointSlot,
  verifyJevExitAdviceTrigger,
} from './exit-advice'
import { authenticateJevResponse, decodeJevResponse, jevModel } from './contract'
import { JevPurpose } from './portfolio'
import { JevResolutionStatus } from './resolution'
import { nativeJevFixture } from './native.test-support'
import { candidateJevProtocolV60OrderFlowDocument, decodeJevProtocol } from './protocol'
import { lintSingleStageQuestions, type SingleStageJaggednessLintIssue } from './single-stage-kernel'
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

  test('resolveJevExitAdviceCheckpointSlot returns discrete post-fill completed minute slots', () => {
    const fillAt = '2026-12-30T14:31:05.000Z'
    expect(resolveJevExitAdviceCheckpointSlot(fillAt, '2026-12-30T14:36:10.000Z')).toBeNull()
    expect(resolveJevExitAdviceCheckpointSlot(fillAt, '2026-12-30T14:37:10.000Z')).toEqual({
      checkpointMinute: 5,
      checkpointMinuteEndAt: '2026-12-30T14:37:00.000Z',
    })
    expect(resolveJevExitAdviceCheckpointSlot(fillAt, '2026-12-30T14:40:59.000Z')).toEqual({
      checkpointMinute: 5,
      checkpointMinuteEndAt: '2026-12-30T14:37:00.000Z',
    })
    expect(resolveJevExitAdviceCheckpointSlot(fillAt, '2026-12-30T14:47:10.000Z')).toEqual({
      checkpointMinute: 15,
      checkpointMinuteEndAt: '2026-12-30T14:47:00.000Z',
    })
  })

  test('computeJevExitAdviceInferenceBudgetMs clamps cleanly against protocol, hold, and broker reserves', () => {
    expect(
      computeJevExitAdviceInferenceBudgetMs({
        protocolInferenceValidityMs: 10_000,
        remainingHoldMs: 300_000,
        brokerFreshRemainingMs: 25_000,
      }),
    ).toBe(2_500)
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
    expect(facts.peakFavorableExcursionBps).toBe(50)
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
    const snapshotId = Result.getOrThrow(
      computeJevExitAdviceSnapshotId({
        cycleId,
        entryDecisionHash: native.portfolio.entryDecisionHash,
        symbol,
        checkpointMinuteEndAt: '2026-09-04T14:46:00.000Z',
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
      checkpointMinuteEndAt: '2026-09-04T14:46:00.000Z',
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
          inferenceValidityMs: v60.inferenceValidityMs,
          advice,
        }),
      ),
    ).toBe(true)
  })
})
