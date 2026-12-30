import { Duration, Effect, Option, Redacted, Result, Schema } from 'effect'
import type { AutonomousCycle } from '../cycle/model'
import { canonicalHashV1Result } from '../hash'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
import { intradayAgeNanos } from '../market-data/intraday/time'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import type { MarketHours } from '../market-hours'
import { loadIntradaySnapshot } from '../observe-composition/intraday-market-data'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { JevClient, JevError } from './client'
import { JevFailure, JevResponseSchema } from './contract'
import {
  decideJevExit,
  JevExitReason,
  validateJevPositionEvidence,
  verifiedPositionQuote,
  xenonPhaseCloseAtMs,
} from './exit'
import {
  buildJevExitAdviceRequest,
  computeExitSpreadBps,
  prepareJevExitAdviceQuote,
  computeJevExitAdviceInferenceBudgetMs,
  computeJevExitAdviceSnapshotId,
  evaluateJevExitAdviceResponse,
  isActionableExitAdviceZone,
  isJevExitAdviceCooldownElapsed,
  JEV_EXIT_ADVICE_EVIDENCE_GAP_RETRY_MS,
  JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS,
  JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS,
  JEV_EXIT_ADVICE_MIN_POST_FILL_BARS,
  JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS,
  jevExitAdvicePolicy,
  jevExitAdvicePolicyHash,
  JevExitAdviceStore,
  makeJevExitAdviceEvaluationReceipt,
  makeJevExitAdviceEvaluationRequest,
  makeJevExitAdviceResolution,
  nextJevExitAdviceEligibleMinuteEndMs,
  resolveJevExitAdviceCheckpointSlot,
  JEV_EXIT_ADVICE_MAX_SPREAD_BPS,
} from './exit-advice'
import type { JevPositionHold } from './hold'
import { JevPurpose } from './portfolio'
import { jevObservationQuery, jevPricingQuery } from './runtime'

const MAX_CACHED_POSITIONS_PER_STORE = 256

interface CachedPositionHistory {
  readonly evaluationCount: number
  readonly latestCheckpointMinuteEndAt: string | null
  readonly nextEligibleMinuteEndMs: number
  readonly syncedAtCheckpointMinuteEndAt: string
}

interface CachedPositionWindow {
  readonly checkpointMinuteEndAt: string
  readonly snapshot: StrategyMarketSnapshot
  readonly postFillBarCount: number
  readonly canEverQualifySustainedWinner: boolean
}

interface PositionConsultationState {
  history?: CachedPositionHistory
  window?: CachedPositionWindow
  evidenceGap?: {
    readonly checkpointMinuteEndAt: string
    readonly retryAfterMs: number
  }
}

const consultationStateByStore = new WeakMap<JevExitAdviceStore['Service'], Map<string, PositionConsultationState>>()

const getConsultationState = (store: JevExitAdviceStore['Service'], key: string): PositionConsultationState => {
  let byPosition = consultationStateByStore.get(store)
  if (byPosition === undefined) {
    byPosition = new Map<string, PositionConsultationState>()
    consultationStateByStore.set(store, byPosition)
  }
  const existing = byPosition.get(key)
  if (existing !== undefined) return existing
  if (byPosition.size >= MAX_CACHED_POSITIONS_PER_STORE) {
    const oldestKey = byPosition.keys().next().value
    if (oldestKey !== undefined) byPosition.delete(oldestKey)
  }
  const created: PositionConsultationState = {}
  byPosition.set(key, created)
  return created
}

const metering = Schema.decodeUnknownResult(
  Schema.Struct({ model: JevResponseSchema.fields.model, usage: JevResponseSchema.fields.usage }),
)

const rejectedUsage = (error: JevError, requestHash: string) => {
  if (error.requestHash !== requestHash || error.rejectedResponse === undefined) return null
  const response = Redacted.value(error.rejectedResponse)
  const digest = canonicalHashV1Result(response)
  if (Result.isFailure(digest) || digest.success !== error.responseHash) return null
  const projection = metering(response)
  return Result.isSuccess(projection) ? projection.success : null
}

export const consultJevPositionExit = (input: {
  readonly cycle: AutonomousCycle
  readonly calendar: MarketHours
  readonly marketData: IntradayMarketDataService
  readonly hold: JevPositionHold
  readonly beforeMs: number
  readonly passDeadlineMs?: number
}) =>
  Effect.gen(function* () {
    const { hold, cycle, calendar, marketData } = input
    const { protocol, symbol, cycleId, sessionDate, authorityGenerationHash, observedAt, source } = hold.evidence
    const { entryDecisionHash } = hold
    if (symbol === undefined || cycleId !== cycle.identity.cycleId) return
    const portfolio = hold.evidence.portfolio
    if (portfolio.purpose !== JevPurpose.Manage || portfolio.exitRequestedAt !== null) return
    const fill = portfolio.entryFills.find((row) => row.symbol === symbol)
    if (fill === undefined) return
    const slot = resolveJevExitAdviceCheckpointSlot(fill.occurredAt, observedAt, protocol.decisionDelaySeconds)
    if (slot === null) return
    const { checkpointMinuteEndAt } = slot
    const checkpointMinuteEndMs = Date.parse(checkpointMinuteEndAt)
    const observedMs = Date.parse(observedAt)
    const store = yield* Effect.serviceOption(JevExitAdviceStore)
    const client = yield* Effect.serviceOption(JevClient)
    if (Option.isNone(store) || Option.isNone(client)) return
    const position = { cycleId, entryDecisionHash, symbol, checkpointMinuteEndAt }
    const { entryPlan, exitAt } = yield* Effect.fromResult(validateJevPositionEvidence(hold.evidence))
    const phaseCloseMs = xenonPhaseCloseAtMs(protocol, entryPlan, calendar, sessionDate)
    const mandatoryAtMs = Math.min(input.beforeMs, Date.parse(exitAt), phaseCloseMs ?? Number.POSITIVE_INFINITY)
    const safetyDeadlineMs = Math.min(mandatoryAtMs, input.passDeadlineMs ?? mandatoryAtMs)
    if (
      !Number.isFinite(mandatoryAtMs) ||
      !Number.isFinite(safetyDeadlineMs) ||
      mandatoryAtMs - observedMs < JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS ||
      safetyDeadlineMs - observedMs < JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS + JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS
    )
      return
    const effectiveExitAt = utcInstantFromEpochMillis(mandatoryAtMs)
    const { quote } = yield* Effect.fromResult(
      verifiedPositionQuote(
        { ...hold.evidence, symbol, ...(isShortExitPlan(entryPlan) ? { positionSide: 'SHORT' as const } : {}) },
        source,
      ),
    )
    if (computeExitSpreadBps(quote.bidPrice, quote.askPrice) > JEV_EXIT_ADVICE_MAX_SPREAD_BPS) return
    const mark = yield* Effect.fromResult(
      prepareJevExitAdviceQuote({
        portfolio,
        exitPlan: entryPlan,
        protocol,
        symbol,
        observedAt,
        exitAt: effectiveExitAt,
        quote,
      }),
    )
    if (!mark.canQualify) return

    const state = getConsultationState(store.value, `${cycleId}:${entryDecisionHash}:${symbol}`)
    // Fast-path: skip DB and full-session snapshot scans while inside cooldown or after reaching the 12-call cap.
    if (state.history !== undefined && checkpointMinuteEndMs < state.history.nextEligibleMinuteEndMs) return
    if (state.history === undefined || state.history.syncedAtCheckpointMinuteEndAt !== checkpointMinuteEndAt) {
      const history = yield* store.value.readPositionHistory(position)
      state.history = {
        ...history,
        nextEligibleMinuteEndMs: nextJevExitAdviceEligibleMinuteEndMs(history),
        syncedAtCheckpointMinuteEndAt: checkpointMinuteEndAt,
      }
      if (!isJevExitAdviceCooldownElapsed(history, checkpointMinuteEndAt)) return
    }

    let contextSnapshot: StrategyMarketSnapshot
    let facts: ReturnType<typeof mark.withMarketContext>
    if (state.window !== undefined && state.window.checkpointMinuteEndAt === checkpointMinuteEndAt) {
      if (state.window.postFillBarCount < JEV_EXIT_ADVICE_MIN_POST_FILL_BARS) return
      if (!mark.isFailedTrade && !state.window.canEverQualifySustainedWinner) return
      contextSnapshot = state.window.snapshot
      facts = mark.withMarketContext(contextSnapshot)
    } else {
      if (
        state.evidenceGap !== undefined &&
        state.evidenceGap.checkpointMinuteEndAt === checkpointMinuteEndAt &&
        observedMs < state.evidenceGap.retryAfterMs
      )
        return
      const query = yield* Effect.fromResult(
        jevObservationQuery(cycle, protocol, calendar, observedAt, JevPurpose.Manage, protocol.candidateSymbols),
      )
      if (query.rangeEndAt !== checkpointMinuteEndAt) {
        state.evidenceGap = {
          checkpointMinuteEndAt,
          retryAfterMs: observedMs + JEV_EXIT_ADVICE_EVIDENCE_GAP_RETRY_MS,
        }
        return
      }
      const loaded = yield* loadIntradaySnapshot(marketData, query).pipe(
        Effect.timeoutOption(Duration.millis(750)),
        Effect.result,
      )
      if (Result.isFailure(loaded) || Option.isNone(loaded.success)) {
        state.evidenceGap = {
          checkpointMinuteEndAt,
          retryAfterMs: observedMs + JEV_EXIT_ADVICE_EVIDENCE_GAP_RETRY_MS,
        }
        return
      }
      contextSnapshot = loaded.success.value
      const heldSymbolNotReady =
        'candidateExclusions' in contextSnapshot.manifest &&
        Array.isArray(contextSnapshot.manifest.candidateExclusions) &&
        contextSnapshot.manifest.candidateExclusions.some(
          (entry) => entry.symbol === symbol && entry.reason === 'not-ready',
        )
      const hasLatestCompletedBar = contextSnapshot.bars.some(
        (bar) =>
          bar.symbol === symbol &&
          bar.final &&
          Date.parse(bar.eventAt) + 60_000 === checkpointMinuteEndMs &&
          intradayAgeNanos(observedAt, bar.ingestedAt) >= 0n,
      )
      if (
        contextSnapshot.manifest.rangeEndAt !== checkpointMinuteEndAt ||
        heldSymbolNotReady ||
        !hasLatestCompletedBar
      ) {
        state.evidenceGap = {
          checkpointMinuteEndAt,
          retryAfterMs: observedMs + JEV_EXIT_ADVICE_EVIDENCE_GAP_RETRY_MS,
        }
        return
      }
      delete state.evidenceGap
      facts = mark.withMarketContext(contextSnapshot)
      const canEverQualifySustainedWinner =
        facts.postFillBarCount >= JEV_EXIT_ADVICE_MIN_POST_FILL_BARS &&
        facts.sustainedPeakFavorableExcursionBps !== null &&
        facts.sustainedPeakFavorableExcursionBps >= jevExitAdvicePolicy.sustainedWinnerPeakMinNetBps - 0.5 &&
        facts.barConfirmedGivebackBps !== null &&
        facts.barConfirmedGivebackBps >= jevExitAdvicePolicy.winnerZoneMinBarGivebackBps - 0.5
      state.window = {
        checkpointMinuteEndAt,
        snapshot: contextSnapshot,
        postFillBarCount: facts.postFillBarCount,
        canEverQualifySustainedWinner,
      }
    }
    if (
      facts.postFillBarCount < JEV_EXIT_ADVICE_MIN_POST_FILL_BARS ||
      !isActionableExitAdviceZone(facts.actionableZone)
    )
      return

    const { request, requestHash } = yield* Effect.fromResult(buildJevExitAdviceRequest(facts))
    const factsHash = yield* Effect.fromResult(canonicalHashV1Result(facts))
    const contextSnapshotId = contextSnapshot.manifest.snapshotId
    const snapshotId = yield* Effect.fromResult(
      computeJevExitAdviceSnapshotId({ ...position, contextSnapshotId, factsHash }),
    )
    const expiresAt = utcInstantFromEpochMillis(observedMs + protocol.inferenceValidityMs)
    const evaluation = yield* Effect.fromResult(
      makeJevExitAdviceEvaluationRequest({
        cycleId,
        authorityGenerationHash,
        snapshotId,
        symbol,
        observedAt,
        expiresAt,
        requestHash,
        request,
      }),
    )
    const remaining = (now: number) =>
      computeJevExitAdviceInferenceBudgetMs({
        protocolInferenceValidityMs: Date.parse(expiresAt) - now,
        remainingHoldMs: safetyDeadlineMs - now,
        brokerFreshRemainingMs: Date.parse(hold.validUntil) - now,
      })
    if (remaining(Date.parse(yield* currentUtcInstant)) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) return
    const claim = yield* store.value.claimRequest({ request: evaluation, entryDecisionHash, checkpointMinuteEndAt })
    if (claim !== 'CLAIMED') {
      const refreshedHistory = yield* store.value.readPositionHistory(position)
      state.history = {
        ...refreshedHistory,
        nextEligibleMinuteEndMs: Math.max(
          nextJevExitAdviceEligibleMinuteEndMs(refreshedHistory),
          checkpointMinuteEndMs + 60_000,
        ),
        syncedAtCheckpointMinuteEndAt: checkpointMinuteEndAt,
      }
      return
    }
    const nextCount = (state.history?.evaluationCount ?? 0) + 1
    state.history = {
      evaluationCount: nextCount,
      latestCheckpointMinuteEndAt: checkpointMinuteEndAt,
      nextEligibleMinuteEndMs: nextJevExitAdviceEligibleMinuteEndMs({
        evaluationCount: nextCount,
        latestCheckpointMinuteEndAt: checkpointMinuteEndAt,
      }),
      syncedAtCheckpointMinuteEndAt: checkpointMinuteEndAt,
    }
    const startedAt = yield* currentUtcInstant
    const budget = remaining(Date.parse(startedAt))
    const response =
      budget < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS
        ? Result.fail(new JevError({ failure: JevFailure.Request, message: 'Exit evidence expired before inference' }))
        : yield* client.value.evaluate(request, budget).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(budget),
              orElse: () =>
                Effect.fail(
                  new JevError({
                    failure: JevFailure.Timeout,
                    message: 'Position consultation exhausted its budget',
                  }),
                ),
            }),
            Effect.result,
          )
    const completedAt = yield* currentUtcInstant
    const rejectedResponse = Result.isFailure(response) ? rejectedUsage(response.failure, requestHash) : null
    const responseHash =
      rejectedResponse === null ? null : yield* Effect.fromResult(canonicalHashV1Result(rejectedResponse))
    const receipt = yield* Effect.fromResult(
      makeJevExitAdviceEvaluationReceipt(evaluation, {
        startedAt,
        completedAt,
        outcome: Result.isSuccess(response)
          ? { status: 'RECEIVED', inference: response.success }
          : {
              status: 'FAILED',
              failure: response.failure.failure,
              httpStatus: response.failure.status ?? null,
              responseHash,
              rejectedResponse,
            },
      }),
    )
    const resolution = yield* Effect.fromResult(makeJevExitAdviceResolution(evaluation, receipt))
    const decision = Result.isSuccess(response)
      ? evaluateJevExitAdviceResponse({ facts, request, rawResponse: response.success.response })
      : undefined
    const action = decision?.action ?? 'HOLD'
    const subreason = decision?.subreason ?? null
    yield* store.value.recordOutcome({
      request: evaluation,
      receipt,
      resolution,
      entryDecisionHash,
      checkpointMinuteEndAt,
      factsHash,
      policyHash: jevExitAdvicePolicyHash,
      action,
      subreason,
    })
    yield* Effect.logInfo('Jev position consultation recorded').pipe(
      Effect.annotateLogs({
        cycleId,
        symbol,
        checkpointMinuteEndAt,
        requestId: evaluation.requestId,
        receiptHash: receipt.receiptHash,
        action,
        subreason,
        outcome: Result.isFailure(response) ? response.failure.failure : 'RECEIVED',
      }),
    )
    if (Result.isFailure(response) || decision?.action !== 'EXIT') return
    const exitObservedAt = yield* currentUtcInstant
    if (
      exitObservedAt >= hold.validUntil ||
      exitObservedAt >= expiresAt ||
      Date.parse(exitObservedAt) >= safetyDeadlineMs
    )
      return
    const pricing = yield* Effect.fromResult(
      jevPricingQuery(cycle, protocol, calendar, exitObservedAt, [symbol], IntradaySnapshotPurpose.Liquidation),
    )
    const refreshed = yield* loadIntradaySnapshot(marketData, pricing).pipe(Effect.timeoutOption(Duration.millis(750)))
    if (Option.isNone(refreshed)) return
    const rows = yield* Effect.fromResult(persistIntradayRecordRows(refreshed.value))
    const target = yield* Effect.fromResult(
      decideJevExit({
        cycleId,
        sessionDate,
        protocol,
        portfolio,
        symbol,
        observedAt: exitObservedAt,
        trigger: {
          reason: JevExitReason.JevExitAdvice,
          manifest: refreshed.value.manifest,
          rows,
          advice: {
            schemaVersion: 'bayn.jev-exit-advice.v1',
            ...position,
            authorityGenerationHash,
            positionSide: facts.positionSide,
            factsObservedAt: observedAt,
            contextSnapshotId,
            facts,
            request,
            requestHash,
            requestId: evaluation.requestId,
            inference: response.success,
            receiptHash: receipt.receiptHash,
            policyHash: jevExitAdvicePolicyHash,
            decision,
          },
        },
      }),
    )
    const now = yield* currentUtcInstant
    if (now >= hold.validUntil || now >= target.commitDeadlineAt || Date.parse(now) >= safetyDeadlineMs) return
    return target
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning('Jev position consultation unavailable').pipe(
        Effect.annotateLogs({
          cycleId: input.hold.evidence.cycleId,
          symbol: input.hold.evidence.symbol,
          reason: cause._tag,
        }),
        Effect.as(undefined),
      ),
    ),
  )
