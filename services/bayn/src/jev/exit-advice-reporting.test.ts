import { describe, expect, test } from 'bun:test'
import { Effect, Metric, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { OrderSide, OrderStatus, OrderType } from '../execution/contracts'
import { canonicalHashV1Result } from '../hash'
import { reconciledStateHash } from '../reconciliation/broker-model'
import type { IntradayBar, IntradayMarketDataService, IntradayQuote } from '../market-data/intraday/model'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { strictParseOptions } from '../schemas'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { analyzeProfitability } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { decodeAuditInput } from '@/tools/reports/live-profitability/evidence'
import { renderAuditMarkdown } from '@/tools/reports/live-profitability/render'
import { buildScorecard, renderScorecardMarkdown } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { ScorecardReceipt } from '@/tools/reports/weekly-attribution/weekly-attribution-receipts'
import { JevClient, JevClientLive } from './client'
import { authenticateJevResponse, decodeJevResponse, JevFailure, jevModel } from './contract'
import {
  buildJevExitAdviceRequest,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  JevExitAdviceStore,
  makeJevExitAdviceEvaluationReceipt,
  makeJevExitAdviceEvaluationRequest,
  prepareJevExitAdviceQuote,
  type JevExitAdvicePositionHistory,
  type JevExitAdviceStoreRecordOutcomeInput,
} from './exit-advice'
import {
  deriveJevExitConsultationOutcome,
  deriveJevHttpStatusRow,
  mergeJevConsultationSummaries,
  mergeJevHttpStatusByPurposeSummaries,
  summarizeJevConsultations,
  summarizeJevHttpStatusByPurpose,
} from './exit-advice-reporting'
import {
  executeJevPositionExitConsultation,
  makeJevExitContextLoader,
  prepareJevPositionExitConsultation,
} from './exit-consultation'
import { decideJevPositionHold } from './hold'
import { nativeJevFixture } from './native.test-support'
import { JevPurpose } from './portfolio'
import {
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV60OrderFlowIdentity,
  decodeJevProtocol,
} from './protocol'
import { jevPricingQuery } from './runtime'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'

const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
const baseCalendar = streamingFixtureRequest().calendar
const accountId = 'v60-exit-reporting-test'
const authorityGenerationHash = '1'.repeat(64)
const fillAt = '2026-09-04T14:31:00.000Z'
const observedAt = '2026-09-04T14:47:10.000Z'

const makeQuote = (symbol: string, bidPrice: number, askPrice: number, eventAt: string): IntradayQuote => ({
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
  askPrice,
  bidSize: 500,
  askSize: 500,
})

const makeBars = (symbol: string, startIso: string, closes: readonly number[]): IntradayBar[] => {
  const startMs = Date.parse(startIso)
  return closes.map((close, idx) => {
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
}

const makeRawResponse = (
  request: ReturnType<typeof buildJevExitAdviceRequest> extends Result.Result<infer T, unknown>
    ? T extends { readonly request: infer R }
      ? R
      : never
    : never,
  action: 'EXIT' | 'HOLD',
  inputTokens = 410,
  outputTokens = 28,
) => {
  const q = JEV_EXIT_ADVICE_QUESTION_NAMES
  const partQuestion = request.questions[q.participationQuality]
  const legend =
    partQuestion?.type === 'score'
      ? Object.fromEntries(partQuestion.criteria.map((description, index) => [String(index), description]))
      : {}
  const regime =
    action === 'EXIT'
      ? { favorable_continuation: 0.05, orderly_pullback: 0.05, stalled_drift: 0.15, adverse_reversal: 0.75 }
      : { favorable_continuation: 0.65, orderly_pullback: 0.2, stalled_drift: 0.1, adverse_reversal: 0.05 }
  const choice = action === 'EXIT' ? 'adverse_reversal' : 'favorable_continuation'
  const probs = { '0': 0.4, '1': 0.45, '2': 0.1, '3': 0.05, '4': 0 }
  return {
    model: jevModel,
    answers: {
      [q.evidenceIdentifiable]: { type: 'noul', noul: 0.9 },
      [q.trajectoryRegime]: { type: 'choice', choice, confidence: 0.85, probabilities: regime },
      [q.thesisIntact]: { type: 'noul', noul: action === 'EXIT' ? 0.15 : 0.75 },
      [q.adverseReversalConfirmed]: { type: 'noul', noul: action === 'EXIT' ? 0.85 : 0.15 },
      [q.continuationLikely]: { type: 'noul', noul: action === 'EXIT' ? 0.15 : 0.75 },
      [q.participationQuality]: {
        type: 'score',
        score: Object.entries(probs).reduce((acc, [k, v]) => acc + Number(k) * v, 0),
        confidence: 0.9,
        probabilities: probs,
        legend,
      },
      [q.winnerExhaustion]: { type: 'noul', noul: 0.2 },
    },
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  }
}

const makeEvalRequest = (
  suffix: string,
  obsAt = observedAt,
  expiresAt = new Date(Date.parse(obsAt) + v60.inferenceValidityMs).toISOString(),
) => {
  const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
  if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
  const symbol = native.portfolio.entryFills[0]!.symbol
  const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
  const entryPrice =
    Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) / 1_000_000
  const short = isShortExitPlan(exitPlan)
  const closes = Array.from({ length: 16 }, (_, i) =>
    short ? entryPrice * (1 + i * 0.0003) : entryPrice * (1 - i * 0.0003),
  )
  const lastClose = closes.at(-1)!
  const quote = makeQuote(symbol, lastClose - 0.01, lastClose + 0.01, obsAt)
  const contextSnapshot = {
    bars: makeBars(symbol, fillAt, closes),
    quotes: [quote],
    trades: [],
    latestQuotes: { [symbol]: quote },
    manifest: { rangeEndAt: '2026-09-04T14:47:00.000Z', snapshotId: 'b'.repeat(64) },
  } as unknown as StrategyMarketSnapshot
  const facts = Result.getOrThrow(
    prepareJevExitAdviceQuote({
      portfolio: native.portfolio,
      exitPlan,
      protocol: v60,
      symbol,
      observedAt: obsAt,
      exitAt: '2026-09-04T20:00:00.000Z',
      quote,
    }),
  ).withMarketContext(contextSnapshot)
  const built = Result.getOrThrow(buildJevExitAdviceRequest(facts))
  const snapshotId = suffix.repeat(64)
  return Result.getOrThrow(
    makeJevExitAdviceEvaluationRequest({
      cycleId: 'a'.repeat(64),
      authorityGenerationHash,
      snapshotId,
      symbol,
      observedAt: obsAt,
      expiresAt,
      requestHash: built.requestHash,
      request: built.request,
    }),
  )
}

const makeReceivedReceipt = (
  evalRequest: ReturnType<typeof makeEvalRequest>,
  action: 'EXIT' | 'HOLD',
  completedAt = '2026-09-04T14:47:10.500Z',
  inputTokens = 410,
  outputTokens = 28,
) => {
  const raw = makeRawResponse(evalRequest.request, action, inputTokens, outputTokens)
  const decoded = Result.getOrThrow(decodeJevResponse(evalRequest.request, raw))
  const responseHash = Result.getOrThrow(canonicalHashV1Result(decoded))
  return Result.getOrThrow(
    makeJevExitAdviceEvaluationReceipt(evalRequest, {
      startedAt: '2026-09-04T14:47:10.100Z',
      completedAt,
      outcome: {
        status: 'RECEIVED',
        inference: {
          requestHash: evalRequest.requestHash,
          responseHash,
          startedAt: '2026-09-04T14:47:10.100Z',
          completedAt,
          response: authenticateJevResponse(evalRequest.requestHash, responseHash, decoded),
        },
      },
    }),
  )
}

describe('Jev MANAGE consultation outcome derivation', () => {
  test('derives all 6 outcomes, actionTaken, metering, and rejects mismatched requestId', () => {
    const req = makeEvalRequest('1')
    const validHoldReceipt = makeReceivedReceipt(req, 'HOLD')
    const validHold = Result.getOrThrow(
      deriveJevExitConsultationOutcome({
        request: req,
        checkpointMinuteEndAt: '2026-09-04T14:47:00.000Z',
        receipt: validHoldReceipt,
        evaluation: { requestId: req.requestId, action: 'HOLD', subreason: null },
      }),
    )
    expect(validHold.outcome).toBe('VALID_HOLD')
    expect(validHold.actionTaken).toBe(false)
    expect(validHold.usageStatus).toBe('RECEIVED_USAGE')
    expect(validHold.inputTokens).toBe('410')
    expect(validHold.outputTokens).toBe('28')
    expect(validHold.httpStatus).toBe(200)

    const validExitReceipt = makeReceivedReceipt(req, 'EXIT')
    const validExitNotTaken = Result.getOrThrow(
      deriveJevExitConsultationOutcome({
        request: req,
        receipt: validExitReceipt,
        evaluation: { requestId: req.requestId, action: 'EXIT', subreason: 'FAILED_THESIS' },
        actionTaken: false,
      }),
    )
    expect(validExitNotTaken.outcome).toBe('VALID_EXIT')
    expect(validExitNotTaken.actionTaken).toBe(false)

    const validExitTaken = Result.getOrThrow(
      deriveJevExitConsultationOutcome({
        request: req,
        receipt: validExitReceipt,
        evaluation: { requestId: req.requestId, action: 'EXIT', subreason: 'PROTECT_WINNER' },
        actionTaken: true,
      }),
    )
    expect(validExitTaken.outcome).toBe('VALID_EXIT')
    expect(validExitTaken.actionTaken).toBe(true)

    // FAILED_HTTP (400 status with unknown usage)
    const http400Receipt = Result.getOrThrow(
      makeJevExitAdviceEvaluationReceipt(req, {
        startedAt: '2026-09-04T14:47:10.100Z',
        completedAt: '2026-09-04T14:47:10.300Z',
        outcome: {
          status: 'FAILED',
          failure: JevFailure.Status,
          httpStatus: 400,
          responseHash: null,
          rejectedResponse: null,
        },
      }),
    )
    const failedHttp = Result.getOrThrow(
      deriveJevExitConsultationOutcome({
        request: req,
        receipt: http400Receipt,
        evaluation: { requestId: req.requestId, action: 'HOLD', subreason: null },
      }),
    )
    expect(failedHttp.outcome).toBe('FAILED_HTTP')
    expect(failedHttp.safeAction).toBe('HOLD')
    expect(failedHttp.httpStatus).toBe(400)
    expect(failedHttp.usageStatus).toBe('UNKNOWN_USAGE')
    expect(failedHttp.inputTokens).toBeNull()

    // FAILED_HTTP with verified rejected usage
    const rejectedBody = { model: jevModel, usage: { input_tokens: 120, output_tokens: 0 } }
    const rejectedHash = Result.getOrThrow(canonicalHashV1Result(rejectedBody))
    const rejectedMeteredReceipt = Result.getOrThrow(
      makeJevExitAdviceEvaluationReceipt(req, {
        startedAt: '2026-09-04T14:47:10.100Z',
        completedAt: '2026-09-04T14:47:10.300Z',
        outcome: {
          status: 'FAILED',
          failure: JevFailure.Status,
          httpStatus: 422,
          responseHash: rejectedHash,
          rejectedResponse: rejectedBody,
        },
      }),
    )
    const rejectedMetered = Result.getOrThrow(
      deriveJevExitConsultationOutcome({
        request: req,
        receipt: rejectedMeteredReceipt,
        evaluation: { requestId: req.requestId, action: 'HOLD', subreason: null },
      }),
    )
    expect(rejectedMetered.outcome).toBe('FAILED_HTTP')
    expect(rejectedMetered.usageStatus).toBe('REJECTED_RESPONSE_USAGE')
    expect(rejectedMetered.inputTokens).toBe('120')
    expect(rejectedMetered.outputTokens).toBe('0')

    // INVALID_ANSWER (JevFailure.Response)
    const invalidReceipt = Result.getOrThrow(
      makeJevExitAdviceEvaluationReceipt(req, {
        startedAt: '2026-09-04T14:47:10.100Z',
        completedAt: '2026-09-04T14:47:10.300Z',
        outcome: {
          status: 'FAILED',
          failure: JevFailure.Response,
          httpStatus: null,
          responseHash: null,
          rejectedResponse: null,
        },
      }),
    )
    const invalidAnswer = Result.getOrThrow(
      deriveJevExitConsultationOutcome({
        request: req,
        receipt: invalidReceipt,
        evaluation: { requestId: req.requestId, action: 'HOLD', subreason: null },
      }),
    )
    expect(invalidAnswer.outcome).toBe('INVALID_ANSWER')
    expect(invalidAnswer.httpStatus).toBe(200)

    // EXPIRED: null receipt, Timeout failure, and RECEIVED completed at/after expiresAt
    expect(
      Result.getOrThrow(deriveJevExitConsultationOutcome({ request: req, receipt: null, evaluation: null })).outcome,
    ).toBe('EXPIRED')
    const timeoutReceipt = Result.getOrThrow(
      makeJevExitAdviceEvaluationReceipt(req, {
        startedAt: '2026-09-04T14:47:10.100Z',
        completedAt: '2026-09-04T14:47:12.600Z',
        outcome: {
          status: 'FAILED',
          failure: JevFailure.Timeout,
          httpStatus: null,
          responseHash: null,
          rejectedResponse: null,
        },
      }),
    )
    expect(
      Result.getOrThrow(deriveJevExitConsultationOutcome({ request: req, receipt: timeoutReceipt, evaluation: null }))
        .outcome,
    ).toBe('EXPIRED')
    const lateReceived = makeReceivedReceipt(req, 'EXIT', req.expiresAt)
    const lateOutcome = Result.getOrThrow(
      deriveJevExitConsultationOutcome({
        request: req,
        receipt: lateReceived,
        evaluation: { requestId: req.requestId, action: 'EXIT', subreason: 'FAILED_THESIS' },
        actionTaken: true,
      }),
    )
    expect(lateOutcome.outcome).toBe('EXPIRED')
    expect(lateOutcome.actionTaken).toBe(false)

    // SKIPPED (Request failure before expiresAt) and NotDispatched (at expiresAt -> EXPIRED with NOT_DISPATCHED usage)
    const skippedReceipt = Result.getOrThrow(
      makeJevExitAdviceEvaluationReceipt(req, {
        startedAt: '2026-09-04T14:47:10.100Z',
        completedAt: '2026-09-04T14:47:10.110Z',
        outcome: {
          status: 'FAILED',
          failure: JevFailure.Request,
          httpStatus: null,
          responseHash: null,
          rejectedResponse: null,
        },
      }),
    )
    const skipped = Result.getOrThrow(
      deriveJevExitConsultationOutcome({ request: req, receipt: skippedReceipt, evaluation: null }),
    )
    expect(skipped.outcome).toBe('SKIPPED')
    expect(skipped.usageStatus).toBe('UNKNOWN_USAGE')
    const notDispatchedReceipt = Result.getOrThrow(
      makeJevExitAdviceEvaluationReceipt(req, {
        startedAt: '2026-09-04T14:47:10.100Z',
        completedAt: req.expiresAt,
        outcome: {
          status: 'FAILED',
          failure: JevFailure.NotDispatched,
          httpStatus: null,
          responseHash: null,
          rejectedResponse: null,
        },
      }),
    )
    const notDispatchedOutcome = Result.getOrThrow(
      deriveJevExitConsultationOutcome({ request: req, receipt: notDispatchedReceipt, evaluation: null }),
    )
    expect(notDispatchedOutcome.outcome).toBe('EXPIRED')
    expect(notDispatchedOutcome.usageStatus).toBe('NOT_DISPATCHED')
    expect(notDispatchedOutcome.inputTokens).toBe('0')
    expect(notDispatchedOutcome.outputTokens).toBe('0')

    // Mismatched requestId fails closed
    const otherReq = makeEvalRequest('2')
    expect(
      Result.isFailure(
        deriveJevExitConsultationOutcome({
          request: otherReq,
          receipt: validHoldReceipt,
          evaluation: null,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        deriveJevExitConsultationOutcome({
          request: req,
          receipt: validHoldReceipt,
          evaluation: { requestId: otherReq.requestId, action: 'HOLD', subreason: null },
        }),
      ),
    ).toBe(true)
  })

  test('classifies claimed requests awaiting receipt as PENDING before expiresAt and EXPIRED at/after expiresAt', () => {
    const req = makeEvalRequest('9')
    const expiresMs = Date.parse(req.expiresAt)
    const beforeExpires = new Date(expiresMs - 1).toISOString()
    const atExpires = req.expiresAt
    const afterExpires = new Date(expiresMs + 1).toISOString()

    // Without receipt: before expiresAt (string & Date) -> PENDING; at/after expiresAt -> EXPIRED.
    for (const cutoff of [beforeExpires, new Date(expiresMs - 1)]) {
      const pending = Result.getOrThrow(
        deriveJevExitConsultationOutcome({ request: req, receipt: null, evaluation: null, asOf: cutoff }),
      )
      expect(pending.outcome).toBe('PENDING')
      expect(pending.safeAction).toBeNull()
      expect(pending.actionTaken).toBe(false)
      expect(pending.httpStatus).toBeNull()
      expect(pending.usageStatus).toBe('UNKNOWN_USAGE')
      expect(pending.inputTokens).toBeNull()
      expect(pending.outputTokens).toBeNull()
    }
    for (const cutoff of [atExpires, new Date(expiresMs), afterExpires, new Date(expiresMs + 1)]) {
      const expired = Result.getOrThrow(
        deriveJevExitConsultationOutcome({ request: req, receipt: null, evaluation: null, asOf: cutoff }),
      )
      expect(expired.outcome).toBe('EXPIRED')
      expect(expired.usageStatus).toBe('UNKNOWN_USAGE')
    }

    // Invalid asOf cutoff fails closed.
    expect(
      Result.isFailure(
        deriveJevExitConsultationOutcome({ request: req, receipt: null, evaluation: null, asOf: 'not-a-timestamp' }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        deriveJevExitConsultationOutcome({ request: req, receipt: null, evaluation: null, asOf: new Date(NaN) }),
      ),
    ).toBe(true)

    // Received later (completedAt < expiresAt): PENDING before/at completedAt, VALID_HOLD after completedAt.
    const completedAt = new Date(Date.parse(req.observedAt) + 500).toISOString()
    const completedMs = Date.parse(completedAt)
    const receivedLater = makeReceivedReceipt(req, 'HOLD', completedAt, 320, 24)
    const evalHold = { requestId: req.requestId, action: 'HOLD' as const, subreason: null }
    expect(
      Result.getOrThrow(
        deriveJevExitConsultationOutcome({
          request: req,
          receipt: receivedLater,
          evaluation: evalHold,
          asOf: new Date(completedMs - 1).toISOString(),
        }),
      ),
    ).toMatchObject({ outcome: 'PENDING', safeAction: null, httpStatus: null, usageStatus: 'UNKNOWN_USAGE' })
    expect(
      Result.getOrThrow(
        deriveJevExitConsultationOutcome({
          request: req,
          receipt: receivedLater,
          evaluation: evalHold,
          asOf: completedAt,
        }),
      ),
    ).toMatchObject({ outcome: 'PENDING', safeAction: null, httpStatus: null, usageStatus: 'UNKNOWN_USAGE' })
    expect(
      Result.getOrThrow(
        deriveJevExitConsultationOutcome({
          request: req,
          receipt: receivedLater,
          evaluation: evalHold,
          asOf: new Date(completedMs + 1).toISOString(),
        }),
      ),
    ).toMatchObject({
      outcome: 'VALID_HOLD',
      safeAction: 'HOLD',
      httpStatus: 200,
      usageStatus: 'RECEIVED_USAGE',
      inputTokens: '320',
      outputTokens: '24',
    })

    // Received at/after expiresAt: PENDING before expiresAt, EXPIRED/UNKNOWN_USAGE at expiresAt, EXPIRED/RECEIVED_USAGE after completedAt.
    const lateAt = new Date(expiresMs + 250).toISOString()
    const lateReceipt = makeReceivedReceipt(req, 'EXIT', lateAt, 350, 25)
    const evalExit = { requestId: req.requestId, action: 'EXIT' as const, subreason: 'FAILED_THESIS' as const }
    expect(
      Result.getOrThrow(
        deriveJevExitConsultationOutcome({
          request: req,
          receipt: lateReceipt,
          evaluation: evalExit,
          actionTaken: true,
          asOf: beforeExpires,
        }),
      ),
    ).toMatchObject({ outcome: 'PENDING', actionTaken: false, usageStatus: 'UNKNOWN_USAGE' })
    expect(
      Result.getOrThrow(
        deriveJevExitConsultationOutcome({
          request: req,
          receipt: lateReceipt,
          evaluation: evalExit,
          actionTaken: true,
          asOf: atExpires,
        }),
      ),
    ).toMatchObject({ outcome: 'EXPIRED', actionTaken: false, usageStatus: 'UNKNOWN_USAGE' })
    expect(
      Result.getOrThrow(
        deriveJevExitConsultationOutcome({
          request: req,
          receipt: lateReceipt,
          evaluation: evalExit,
          actionTaken: true,
          asOf: new Date(Date.parse(lateAt) + 1).toISOString(),
        }),
      ),
    ).toMatchObject({ outcome: 'EXPIRED', actionTaken: false, usageStatus: 'RECEIVED_USAGE', httpStatus: 200 })

    // Summary, merge, and markdown rendering carry pending counts faithfully.
    const pendingRecord = Result.getOrThrow(
      deriveJevExitConsultationOutcome({ request: req, receipt: null, evaluation: null, asOf: beforeExpires }),
    )
    const summary = summarizeJevConsultations([pendingRecord])
    expect(summary).toMatchObject({ total: 1, pending: 1, expired: 0, unknownUsage: 1 })
    expect(mergeJevConsultationSummaries([summary, summary])).toMatchObject({
      total: 2,
      pending: 2,
      expired: 0,
      unknownUsage: 2,
    })
  })

  test('Dec 31 regression: 4 HTTP 400 receipts joined with HOLD evaluations never count as valid HOLD', () => {
    const records = ['1', '2', '3', '4'].map((suffix) => {
      const req = makeEvalRequest(suffix)
      const receipt = Result.getOrThrow(
        makeJevExitAdviceEvaluationReceipt(req, {
          startedAt: '2026-09-04T14:47:10.100Z',
          completedAt: '2026-09-04T14:47:10.300Z',
          outcome: {
            status: 'FAILED',
            failure: JevFailure.Status,
            httpStatus: 400,
            responseHash: null,
            rejectedResponse: null,
          },
        }),
      )
      return Result.getOrThrow(
        deriveJevExitConsultationOutcome({
          request: req,
          receipt,
          evaluation: { requestId: req.requestId, action: 'HOLD', subreason: null },
          actionTaken: false,
        }),
      )
    })
    expect(summarizeJevConsultations(records)).toEqual({
      total: 4,
      validHold: 0,
      validExit: 0,
      failedHttp: 4,
      invalidAnswer: 0,
      expired: 0,
      pending: 0,
      skipped: 0,
      actionTaken: 0,
      metered: 0,
      notDispatched: 0,
      unknownUsage: 4,
      inputTokens: '0',
      outputTokens: '0',
      httpStatuses: { '400': 4 },
    })
  })

  test('executeJevPositionExitConsultation records FAILED_HTTP 400 metric and preserves safe HOLD without action', async () => {
    const native = nativeJevFixture(JevPurpose.Manage, fillAt, accountId, candidateJevProtocolV60OrderFlowDocument)
    if (native.portfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
    const symbol = native.portfolio.entryFills[0]!.symbol
    const exitPlan = native.portfolio.exitPolicy.plans[symbol]!
    const entryPrice =
      Number(native.portfolio.brokerState.positions.find((p) => p.symbol === symbol)!.averageEntryPriceMicros) /
      1_000_000
    const short = isShortExitPlan(exitPlan)
    const stopPrice = Number(exitPlan.levels.stopPriceMicros) / 1_000_000
    const targetAdverseFraction = Math.min(0.0025, (Math.abs(entryPrice - stopPrice) / entryPrice) * 0.6)
    const stepFraction = Math.max(0.00012, targetAdverseFraction / 16)
    const closes = Array.from({ length: 16 }, (_, i) =>
      short ? entryPrice * (1 + (i + 1) * stepFraction) : entryPrice * (1 - (i + 1) * stepFraction),
    )
    const px = closes.at(-1)!
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(
        { identity: native.draft.identity, window: native.draft.window },
        v60,
        baseCalendar,
        observedAt,
        [symbol],
        IntradaySnapshotPurpose.Liquidation,
      ),
    )
    const rawPricing = makeIntradayMomentumTestSnapshot(
      v60,
      { ...pricingQuery, archiveWatermarks: [] },
      { [symbol]: 0 },
    )
    const pricingQuotes = rawPricing.quotes.map((q) =>
      q.symbol === symbol
        ? {
            ...q,
            bidPrice: px - 0.01,
            askPrice: px + 0.01,
            bidSize: 500,
            askSize: 500,
            eventAt: observedAt,
            ingestedAt: observedAt,
          }
        : q,
    )
    const builtPricing = streamingFixtureFromRaw({ ...rawPricing, quotes: pricingQuotes }, pricingQuery).snapshot
    const account = { ...native.portfolio.brokerState.account, observedAt }
    const positions = native.portfolio.brokerState.positions.map((p) => ({ ...p, observedAt }))
    const orders = native.portfolio.brokerState.orders
      .map((o) => ({ ...o, observedAt }))
      .toSorted((a, b) => a.brokerOrderId.localeCompare(b.brokerOrderId))
    const stateHash = Result.getOrThrow(
      reconciledStateHash({
        account,
        positions,
        positionsObservedAt: observedAt,
        orders,
        ordersObservedAt: observedAt,
        accountingHash: native.portfolio.brokerState.accountingHash,
      }),
    )
    const portfolio = {
      ...native.portfolio,
      brokerState: {
        ...native.portfolio.brokerState,
        account,
        positions,
        positionsObservedAt: observedAt,
        orders,
        ordersObservedAt: observedAt,
        reconciliation: {
          ...native.portfolio.brokerState.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      },
    }
    const hold = Result.getOrThrow(
      decideJevPositionHold({
        cycleId: native.draft.identity.cycleId,
        sessionDate: native.draft.identity.executionSessionDate,
        protocol: v60,
        portfolio,
        observedAt,
        symbol,
        authorityGenerationHash,
        source: { manifest: builtPricing.manifest, rows: Result.getOrThrow(persistIntradayRecordRows(builtPricing)) },
      }),
    )
    const cycle = { ...native.draft, state: 'ACTIVE' as const } as unknown as Parameters<
      typeof prepareJevPositionExitConsultation
    >[0]['cycle']

    const marketData: IntradayMarketDataService = {
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) => {
        const raw = makeIntradayMomentumTestSnapshot(v60, { ...query, archiveWatermarks: [] }, { [symbol]: 0 })
        const startMs = Math.floor(Date.parse(fillAt) / 60_000) * 60_000
        const bars = raw.bars.map((bar) => {
          if (bar.symbol !== symbol) return bar
          const idx = Math.round((Date.parse(bar.eventAt) - startMs) / 60_000)
          const close = closes[idx]
          if (close === undefined) return bar
          const open = idx === 0 ? close : (closes[idx - 1] ?? close)
          return {
            ...bar,
            open,
            high: Math.max(open, close) + 0.01,
            low: Math.min(open, close) - 0.01,
            close,
            volume: 1000,
            vwap: close,
          }
        })
        const quotes = raw.quotes.map((q) =>
          q.symbol === symbol
            ? {
                ...q,
                bidPrice: px - 0.01,
                askPrice: px + 0.01,
                bidSize: 500,
                askSize: 500,
                eventAt: query.observedAt,
                ingestedAt: query.observedAt,
              }
            : q,
        )
        return Effect.succeed(streamingFixtureFromRaw({ ...raw, bars, quotes }, query).snapshot)
      },
    }

    const recorded: JevExitAdviceStoreRecordOutcomeInput[] = []
    const store: JevExitAdviceStore['Service'] = {
      readPositionHistory: () =>
        Effect.succeed<JevExitAdvicePositionHistory>({ evaluationCount: 0, latestCheckpointMinuteEndAt: null }),
      claimRequest: () => Effect.succeed('CLAIMED' as const),
      recordOutcome: (input) =>
        Effect.sync(() => {
          recorded.push(input)
        }),
    }

    let httpCalls = 0
    const recordingHttp = HttpClient.make((request) =>
      Effect.sync(() => {
        httpCalls += 1
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ error: 'unused asset' }), { status: 400 }),
        )
      }),
    )

    const { returned, snapshots } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        const prepared = yield* prepareJevPositionExitConsultation({
          loadContextSnapshot: makeJevExitContextLoader(marketData),
          cycle,
          calendar: baseCalendar,
          marketData,
          hold,
          beforeMs: Date.parse('2026-09-04T19:00:00.000Z'),
        })
        expect(prepared).toBeDefined()
        const result = yield* executeJevPositionExitConsultation(prepared!)
        const captured = yield* Metric.snapshot
        return { returned: result, snapshots: captured }
      }).pipe(
        Effect.provideService(JevExitAdviceStore, store),
        Effect.provide(JevClientLive(Redacted.make('test-key'), 1_000)),
        Effect.provideService(HttpClient.HttpClient, recordingHttp),
        Effect.provideService(Metric.MetricRegistry, new Map()),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(httpCalls).toBe(1)
    expect(returned).toBeUndefined()
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.action).toBe('HOLD')
    expect(recorded[0]!.subreason).toBeNull()
    expect(recorded[0]!.receipt.outcome).toMatchObject({
      status: 'FAILED',
      failure: JevFailure.Status,
      httpStatus: 400,
    })

    const outcomeCounters = snapshots.filter((s) => s.id === 'bayn_jev_exit_consultation_outcomes_total')
    expect(outcomeCounters).toHaveLength(1)
    expect(outcomeCounters[0]!.attributes).toMatchObject({
      outcome: 'FAILED_HTTP',
      purpose: 'MANAGE',
      http_status: '400',
    })
    expect((outcomeCounters[0]!.state as { readonly count: number }).count).toBe(1)
    expect(snapshots.filter((s) => s.id === 'bayn_jev_exit_consultation_actions_taken_total')).toHaveLength(0)
  })
})

describe('Jev HTTP status by purpose and scorecard reporting', () => {
  test('counts HTTP statuses separately across ENTRY, MANAGE, and OTHER with honest metering', () => {
    const req = makeEvalRequest('1')
    const okReceipt = makeReceivedReceipt(req, 'HOLD', '2026-09-04T14:47:10.500Z', 300, 20)
    const fail400 = Result.getOrThrow(
      makeJevExitAdviceEvaluationReceipt(req, {
        startedAt: '2026-09-04T14:47:10.100Z',
        completedAt: '2026-09-04T14:47:10.300Z',
        outcome: {
          status: 'FAILED',
          failure: JevFailure.Status,
          httpStatus: 400,
          responseHash: null,
          rejectedResponse: null,
        },
      }),
    )
    const notDispatched = Result.getOrThrow(
      makeJevExitAdviceEvaluationReceipt(req, {
        startedAt: '2026-09-04T14:47:10.100Z',
        completedAt: req.expiresAt,
        outcome: {
          status: 'FAILED',
          failure: JevFailure.NotDispatched,
          httpStatus: null,
          responseHash: null,
          rejectedResponse: null,
        },
      }),
    )
    const entryReq = { schemaVersion: 'bayn.jev-evaluation-request.v3', request: { protocol: { model: jevModel } } }
    const entryOk = {
      outcome: {
        status: 'COMPLETED',
        completion: {
          jev: {
            status: 'RECEIVED',
            inference: { response: { model: jevModel, usage: { input_tokens: 500, output_tokens: 40 } } },
          },
        },
      },
    }
    const entryFail = {
      outcome: { status: 'COMPLETED', completion: { jev: { status: 'FAILED', httpStatus: 500, usage: null } } },
    }
    const entrySkip = { outcome: { status: 'COMPLETED', completion: { jev: { status: 'NOT_DISPATCHED' } } } }
    const otherReq = {
      schemaVersion: 'bayn.jev-evaluation-request.v1',
      request: { model: jevModel, state: { task: { decisionPurpose: 'DEBUG' } } },
    }

    const rows = [
      deriveJevHttpStatusRow({ request: req, receipt: okReceipt }),
      deriveJevHttpStatusRow({ request: req, receipt: fail400 }),
      deriveJevHttpStatusRow({ request: req, receipt: notDispatched }),
      deriveJevHttpStatusRow({ request: entryReq, receipt: entryOk }),
      deriveJevHttpStatusRow({ request: entryReq, receipt: entryFail }),
      deriveJevHttpStatusRow({ request: entryReq, receipt: entrySkip }),
      deriveJevHttpStatusRow({ request: otherReq, receipt: null }),
    ].filter((row) => row !== null)

    const summary = summarizeJevHttpStatusByPurpose(rows)
    expect(summary.MANAGE).toEqual({
      total: 3,
      received: 1,
      failed: 2,
      notDispatched: 1,
      metered: 1,
      unknownUsage: 1,
      inputTokens: '300',
      outputTokens: '20',
      byStatus: { '200': 1, '400': 1, NOT_DISPATCHED: 1 },
    })
    expect(summary.ENTRY).toEqual({
      total: 3,
      received: 1,
      failed: 1,
      notDispatched: 1,
      metered: 1,
      unknownUsage: 1,
      inputTokens: '500',
      outputTokens: '40',
      byStatus: { '200': 1, '500': 1, NOT_DISPATCHED: 1 },
    })
    expect(summary.OTHER).toEqual({
      total: 1,
      received: 0,
      failed: 0,
      notDispatched: 0,
      metered: 0,
      unknownUsage: 1,
      inputTokens: '0',
      outputTokens: '0',
      byStatus: { NONE: 1 },
    })
    expect(mergeJevHttpStatusByPurposeSummaries([summary, summary]).MANAGE.byStatus).toEqual({
      '200': 2,
      '400': 2,
      NOT_DISPATCHED: 2,
    })
  })

  test('normalizes client-produced JevFailure.Response with null httpStatus to HTTP 200 across MANAGE and ENTRY', async () => {
    const req = makeEvalRequest('3')
    const malformedHttp = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(JSON.stringify({ invalid: true }), { status: 200 })),
      ),
    )
    const result = await Effect.runPromise(
      JevClient.pipe(
        Effect.flatMap((client) => client.evaluate(req.request, 1_000)),
        Effect.provide(JevClientLive(Redacted.make('test-key'), 1_000)),
        Effect.provideService(HttpClient.HttpClient, malformedHttp),
        Effect.result,
      ),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.failure).toBe(JevFailure.Response)
      expect(result.failure.status).toBeUndefined()
      const receipt = Result.getOrThrow(
        makeJevExitAdviceEvaluationReceipt(req, {
          startedAt: '2026-09-04T14:47:10.100Z',
          completedAt: '2026-09-04T14:47:10.300Z',
          outcome: {
            status: 'FAILED',
            failure: result.failure.failure,
            httpStatus: result.failure.status ?? null,
            responseHash: null,
            rejectedResponse: null,
          },
        }),
      )
      const outcome = Result.getOrThrow(
        deriveJevExitConsultationOutcome({
          request: req,
          receipt,
          evaluation: { requestId: req.requestId, action: 'HOLD', subreason: null },
        }),
      )
      expect(outcome.outcome).toBe('INVALID_ANSWER')
      expect(outcome.httpStatus).toBe(200)
      const manageRow = deriveJevHttpStatusRow({ request: req, receipt })
      expect(manageRow).toMatchObject({ purpose: 'MANAGE', statusKey: '200', failed: true, received: false })
    }

    const entryReq = { schemaVersion: 'bayn.jev-evaluation-request.v3', request: { protocol: { model: jevModel } } }
    const entryInvalidAnswer = {
      outcome: {
        status: 'COMPLETED',
        completion: { jev: { status: 'FAILED', failure: JevFailure.Response, httpStatus: null, usage: null } },
      },
    }
    const entryRow = deriveJevHttpStatusRow({ request: entryReq, receipt: entryInvalidAnswer })
    expect(entryRow).toMatchObject({
      purpose: 'ENTRY',
      statusKey: '200',
      failed: true,
      received: false,
      usageStatus: 'UNKNOWN_USAGE',
    })
  })

  test('buildScorecard, ScorecardReceipt, and renderScorecardMarkdown carry truthful consultation and HTTP status counts', () => {
    const date = '2026-01-02'
    const at = (time: string) => `${date}T${time}Z`
    const jevConsultations = {
      total: 4,
      validHold: 0,
      validExit: 0,
      failedHttp: 4,
      invalidAnswer: 0,
      expired: 0,
      pending: 0,
      skipped: 0,
      actionTaken: 0,
      metered: 0,
      notDispatched: 0,
      unknownUsage: 4,
      inputTokens: '0',
      outputTokens: '0',
      httpStatuses: { '400': 4 },
    }
    const jevHttpStatusByPurpose = {
      ENTRY: {
        total: 1,
        received: 1,
        failed: 0,
        notDispatched: 0,
        metered: 1,
        unknownUsage: 0,
        inputTokens: '500',
        outputTokens: '40',
        byStatus: { '200': 1 },
      },
      MANAGE: {
        total: 4,
        received: 0,
        failed: 4,
        notDispatched: 0,
        metered: 0,
        unknownUsage: 4,
        inputTokens: '0',
        outputTokens: '0',
        byStatus: { '400': 4 },
      },
      OTHER: {
        total: 0,
        received: 0,
        failed: 0,
        notDispatched: 0,
        metered: 0,
        unknownUsage: 0,
        inputTokens: '0',
        outputTokens: '0',
        byStatus: {},
      },
    }
    const input = Result.getOrThrow(
      decodeAuditInput({
        schemaVersion: 'bayn.live-profitability-evidence.v3',
        sessions: [
          {
            date,
            asOf: at('22:05:00.000'),
            expectedSession: null,
            dayStartAt: at('05:00:00.000'),
            calendar: { openAt: at('14:30:00.000'), closeAt: at('21:00:00.000') },
            openingEquityMicros: '100000000000',
            openingPositions: [],
            positionMarks: [],
            jevConsultations,
            jevHttpStatusByPurpose,
            entries: [
              {
                id: 'entry',
                sleeve: 'JEV_V60',
                symbol: 'NVDA',
                side: OrderSide.Sell,
                quantityAtoms: '1000000000',
                signalMicros: '100000000',
                referenceMicros: '100000000',
                holdMinutes: 45,
              },
            ],
            orders: [
              {
                id: 'enter',
                entryId: 'entry',
                side: OrderSide.Sell,
                openedAt: at('15:00:00.000000001'),
                terminalAt: at('15:00:00.000000003'),
                exitReferenceMicros: null,
              },
              {
                id: 'exit',
                entryId: null,
                side: OrderSide.Buy,
                openedAt: at('15:40:00.000000001'),
                terminalAt: at('15:40:00.000000003'),
                exitReferenceMicros: '100000000',
              },
            ].map((order) => ({
              ...order,
              parentId: null,
              symbol: 'NVDA',
              type: OrderType.Limit,
              status: OrderStatus.Filled,
              quantityAtoms: '1000000000',
              limitMicros: '100000000',
              stopMicros: null,
              protective: false,
            })),
            fills: [
              {
                id: 'a',
                orderId: 'enter',
                side: OrderSide.Sell,
                at: at('15:00:00.000000002'),
                priceAtoms: '100000000000',
                realizedMicros: '0',
              },
              {
                id: 'b',
                orderId: 'exit',
                side: OrderSide.Buy,
                at: at('15:40:00.000000002'),
                priceAtoms: '100000000000',
                realizedMicros: '1000000',
              },
            ].map((fill) => ({ ...fill, symbol: 'NVDA', quantityAtoms: '1000000000', feeMicros: '0' })),
            reconciliation: {
              at: at('22:01:00.000'),
              positionsAt: at('22:00:00.000'),
              exact: true,
              coversActivity: true,
              positionCount: 0,
              positions: [],
            },
            controller: [
              {
                id: 'pass',
                at: at('15:01:00.000'),
                noAdmissibleCut: false,
                closeMarketDataUnavailable: false,
                closeWindowExpired: false,
              },
            ],
            market: { bars: [], quotes: [] },
            postedFeeDebitMicros: '0',
            pendingFees: 0,
            missingFillEvents: 0,
            unverifiedDecisions: 0,
          },
        ],
      }),
    )
    const audit = analyzeProfitability(input)
    const card = Result.getOrThrow(
      buildScorecard(
        { intraday: [audit] },
        {
          date,
          intradayAccountId: 'paper',
          strategyProtocol: candidateJevProtocolV60OrderFlowIdentity.protocolHash,
        },
      ),
    )
    const decoded = Result.getOrThrow(Schema.decodeUnknownResult(ScorecardReceipt, strictParseOptions)(card))
    expect(decoded.jevConsultations).toEqual(jevConsultations)
    expect(decoded.jevHttpStatusByPurpose).toEqual(jevHttpStatusByPurpose)
    const markdown = renderScorecardMarkdown(card)
    expect(markdown).toContain('valid HOLD 0, valid EXIT 0, failed HTTP 4')
    expect(markdown).toContain('expired 0, pending 0, skipped 0')
    expect(markdown).toContain('HTTP: 400=4')
    expect(markdown).toContain('ENTRY (n=1, ok=1, failed=0, notDispatched=0, unknownUsage=0: 200=1)')
    expect(markdown).toContain('MANAGE (n=4, ok=0, failed=4, notDispatched=0, unknownUsage=4: 400=4)')
  })

  test('explicit UNAVAILABLE flows through audit, scorecard, weekly receipt, and fails closed across mixed sessions', () => {
    const unavailable = { status: 'UNAVAILABLE' as const, reason: 'INSUFFICIENT_PRIVILEGES' as const }
    const makeSession = (date: string, jevConsultations: unknown, jevHttpStatusByPurpose: unknown) => {
      const at = (time: string) => `${date}T${time}Z`
      return analyzeProfitability(
        Result.getOrThrow(
          decodeAuditInput({
            schemaVersion: 'bayn.live-profitability-evidence.v3',
            sessions: [
              {
                date,
                asOf: at('22:05:00.000'),
                expectedSession: null,
                dayStartAt: at('05:00:00.000'),
                calendar: { openAt: at('14:30:00.000'), closeAt: at('21:00:00.000') },
                openingEquityMicros: '100000000000',
                openingPositions: [],
                positionMarks: [],
                jevConsultations,
                jevHttpStatusByPurpose,
                entries: [
                  {
                    id: 'entry',
                    sleeve: 'JEV_V60',
                    symbol: 'NVDA',
                    side: OrderSide.Sell,
                    quantityAtoms: '1000000000',
                    signalMicros: '100000000',
                    referenceMicros: '100000000',
                    holdMinutes: 45,
                  },
                ],
                orders: [
                  {
                    id: 'enter',
                    entryId: 'entry',
                    side: OrderSide.Sell,
                    openedAt: at('15:00:00.000000001'),
                    terminalAt: at('15:00:00.000000003'),
                    exitReferenceMicros: null,
                  },
                  {
                    id: 'exit',
                    entryId: null,
                    side: OrderSide.Buy,
                    openedAt: at('15:40:00.000000001'),
                    terminalAt: at('15:40:00.000000003'),
                    exitReferenceMicros: '100000000',
                  },
                ].map((order) => ({
                  ...order,
                  parentId: null,
                  symbol: 'NVDA',
                  type: OrderType.Limit,
                  status: OrderStatus.Filled,
                  quantityAtoms: '1000000000',
                  limitMicros: '100000000',
                  stopMicros: null,
                  protective: false,
                })),
                fills: [
                  {
                    id: 'a',
                    orderId: 'enter',
                    side: OrderSide.Sell,
                    at: at('15:00:00.000000002'),
                    priceAtoms: '100000000000',
                    realizedMicros: '0',
                  },
                  {
                    id: 'b',
                    orderId: 'exit',
                    side: OrderSide.Buy,
                    at: at('15:40:00.000000002'),
                    priceAtoms: '100000000000',
                    realizedMicros: '1000000',
                  },
                ].map((fill) => ({ ...fill, symbol: 'NVDA', quantityAtoms: '1000000000', feeMicros: '0' })),
                reconciliation: {
                  at: at('22:01:00.000'),
                  positionsAt: at('22:00:00.000'),
                  exact: true,
                  coversActivity: true,
                  positionCount: 0,
                  positions: [],
                },
                controller: [
                  {
                    id: 'pass',
                    at: at('15:01:00.000'),
                    noAdmissibleCut: false,
                    closeMarketDataUnavailable: false,
                    closeWindowExpired: false,
                  },
                ],
                market: { bars: [], quotes: [] },
                postedFeeDebitMicros: '0',
                pendingFees: 0,
                missingFillEvents: 0,
                unverifiedDecisions: 0,
              },
            ],
          }),
        ),
      )
    }

    const restrictedAudit = makeSession('2026-01-02', unavailable, unavailable)
    const auditMd = renderAuditMarkdown(restrictedAudit)
    expect(auditMd).toContain(
      'unavailable (restricted database role lacks SELECT on Jev evaluation/exit-advice tables)',
    )
    expect(auditMd).toContain('unavailable (restricted database role lacks SELECT on Jev evaluation tables)')

    const availableAudit = makeSession(
      '2026-01-05',
      {
        total: 1,
        validHold: 0,
        validExit: 0,
        failedHttp: 1,
        invalidAnswer: 0,
        expired: 0,
        pending: 0,
        skipped: 0,
        actionTaken: 0,
        metered: 0,
        notDispatched: 0,
        unknownUsage: 1,
        inputTokens: '0',
        outputTokens: '0',
        httpStatuses: { '400': 1 },
      },
      {
        ENTRY: {
          total: 0,
          received: 0,
          failed: 0,
          notDispatched: 0,
          metered: 0,
          unknownUsage: 0,
          inputTokens: '0',
          outputTokens: '0',
          byStatus: {},
        },
        MANAGE: {
          total: 1,
          received: 0,
          failed: 1,
          notDispatched: 0,
          metered: 0,
          unknownUsage: 1,
          inputTokens: '0',
          outputTokens: '0',
          byStatus: { '400': 1 },
        },
        OTHER: {
          total: 0,
          received: 0,
          failed: 0,
          notDispatched: 0,
          metered: 0,
          unknownUsage: 0,
          inputTokens: '0',
          outputTokens: '0',
          byStatus: {},
        },
      },
    )
    const card = Result.getOrThrow(buildScorecard({ intraday: [restrictedAudit, availableAudit] }))
    const decoded = Result.getOrThrow(Schema.decodeUnknownResult(ScorecardReceipt, strictParseOptions)(card))
    expect(decoded.jevConsultations).toEqual(unavailable)
    expect(decoded.jevHttpStatusByPurpose).toEqual(unavailable)
    const md = renderScorecardMarkdown(card)
    expect(md).toContain('unavailable (restricted database role lacks SELECT on Jev evaluation/exit-advice tables)')
    expect(md).toContain('unavailable (restricted database role lacks SELECT on Jev evaluation tables)')
  })
})
