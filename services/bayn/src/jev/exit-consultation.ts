import { Duration, Effect, Option, Redacted, Result, Schema } from 'effect'
import { compareCodePoint } from '../compare'
import type { AutonomousCycle } from '../cycle/model'
import type { OperationalError } from '../errors'
import { canonicalHashV1Result } from '../hash'
import {
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
  type IntradaySnapshotQuery,
} from '../market-data/intraday/model'
import { compareIntradayInstants, intradayAgeNanos } from '../market-data/intraday/time'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import {
  pendingBarRevisionAvailableAtForSnapshot,
  type StrategyMarketSnapshot,
  type VerifiedStrategyMarketSnapshot,
} from '../market-data/streaming/snapshot'
import type { MarketHours } from '../market-hours'
import { loadIntradaySnapshot } from '../observe-composition/intraday-market-data'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { currentUtcInstant, parseUtcMillis, utcInstantFromEpochMillis } from '../time'
import { JevClient, JevError } from './client'
import { JevFailure, JevResponseSchema, type JevRequest } from './contract'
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
  computeJevExitAdviceInferenceBudgetMs,
  computeJevExitAdviceSnapshotId,
  evaluateJevExitAdviceResponse,
  isActionableExitAdviceZone,
  isJevExitAdviceCooldownElapsed,
  JEV_EXIT_ADVICE_MAX_SPREAD_BPS,
  JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS,
  JEV_EXIT_ADVICE_MIN_POST_FILL_BARS,
  JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS,
  jevExitAdvicePolicyHash,
  JevExitAdviceStore,
  makeJevExitAdviceEvaluationReceipt,
  makeJevExitAdviceEvaluationRequest,
  makeJevExitAdviceResolution,
  prepareJevExitAdviceQuote,
  recheckJevExitAdviceActionableZone,
  resolveJevExitAdviceCheckpointSlot,
  type JevExitAdviceFacts,
  type JevExitAdviceWindowBarSummary,
} from './exit-advice'
import type { JevPositionHold } from './hold'
import { JevPurpose } from './portfolio'
import { jevObservationQuery, jevPricingQuery } from './runtime'

const MAX_OBSERVED_WINDOWS = 128

interface ObservedWindowEntry {
  readonly summary: JevExitAdviceWindowBarSummary
  readonly validFromObservedMs: number
  readonly validBeforeObservedMs: number | null
}

const observedWindowsByStore = new WeakMap<
  JevExitAdviceStore['Service'],
  WeakMap<IntradayMarketDataService, Map<string, ObservedWindowEntry>>
>()

const getObservedWindows = (
  store: JevExitAdviceStore['Service'],
  marketData: IntradayMarketDataService,
): Map<string, ObservedWindowEntry> => {
  let byMarketData = observedWindowsByStore.get(store)
  if (byMarketData === undefined) {
    byMarketData = new WeakMap()
    observedWindowsByStore.set(store, byMarketData)
  }
  let windows = byMarketData.get(marketData)
  if (windows === undefined) {
    windows = new Map()
    byMarketData.set(marketData, windows)
  }
  return windows
}

const getCachedWindow = (windows: Map<string, ObservedWindowEntry>, key: string): ObservedWindowEntry | undefined => {
  const existing = windows.get(key)
  if (existing === undefined) return undefined
  windows.delete(key)
  windows.set(key, existing)
  return existing
}

const setCachedWindow = (windows: Map<string, ObservedWindowEntry>, key: string, entry: ObservedWindowEntry): void => {
  if (windows.has(key)) {
    windows.delete(key)
  } else if (windows.size >= MAX_OBSERVED_WINDOWS) {
    const oldest = windows.keys().next()
    if (oldest.done !== true) windows.delete(oldest.value)
  }
  windows.set(key, entry)
}

const barsEvidenceKey = (manifest: StrategyMarketSnapshot['manifest']): string | null => {
  const barsTopic = manifest.sourceTopics.bars
  const streaming = manifest.streaming
  const barPositions = streaming.positions
    .filter((pos) => pos.topic === barsTopic)
    .toSorted((left, right) => left.partition - right.partition)
  if (barPositions.length === 0) return null
  const cutIdentity =
    streaming.schemaVersion === 'bayn.streaming-input-cut.v1'
      ? `stream:${streaming.bootstrap.epoch}`
      : `sim:${streaming.runId}:${streaming.sourceManifestHash}`
  return `${cutIdentity}|${manifest.universeId}|${manifest.feed}|${barsTopic}|${barPositions
    .map((pos) => `${pos.partition}:${pos.offset}`)
    .join(',')}`
}

const hasFutureAvailableStreamingRecord = (
  manifest: StrategyMarketSnapshot['manifest'],
  observedMs: number,
): boolean => {
  const { streaming } = manifest
  for (const record of streaming.records) {
    if (record.availableAtMs > observedMs) return true
  }
  for (const feature of streaming.features) {
    if (feature.availableAtMs > observedMs) return true
  }
  if (streaming.barPublications !== undefined) {
    for (const publication of streaming.barPublications) {
      if (publication.receipt.availableAtMs > observedMs) return true
    }
  }
  return false
}

const roundBps = (value: number): number => Math.round(value * 100) / 100

const computeDirectionalReturnBps = (entryPrice: number, exitPrice: number, side: 'LONG' | 'SHORT'): number => {
  if (entryPrice <= 0 || exitPrice <= 0) return 0
  return side === 'LONG'
    ? ((exitPrice - entryPrice) / entryPrice) * 10_000
    : ((entryPrice - exitPrice) / entryPrice) * 10_000
}

const inspectSymbolWindowBars = (input: {
  readonly bars: StrategyMarketSnapshot['bars']
  readonly symbol: string
  readonly positionSide: 'LONG' | 'SHORT'
  readonly fillBasisPriceMicros: string
  readonly estimatedRoundTripFeeBps: number
  readonly firstFillMs: number
  readonly observedAt: string
  readonly checkpointMinuteEndMs: number
}): {
  readonly hasLatestMinuteBar: boolean
  readonly hasFutureIngestedSymbolBar: boolean
  readonly failedConfirmedByBars: boolean
} => {
  let hasLatestMinuteBar = false
  let hasFutureIngestedSymbolBar = false
  const postFillBars: StrategyMarketSnapshot['bars'][number][] = []
  for (const bar of input.bars) {
    if (bar.symbol !== input.symbol || !bar.final) continue
    const barStartMs = Date.parse(bar.eventAt)
    const barEndMs = barStartMs + 60_000
    if (barEndMs > input.checkpointMinuteEndMs) continue
    if (intradayAgeNanos(input.observedAt, bar.ingestedAt) < 0n) {
      hasFutureIngestedSymbolBar = true
      continue
    }
    if (barEndMs === input.checkpointMinuteEndMs) hasLatestMinuteBar = true
    if (barStartMs >= input.firstFillMs) postFillBars.push(bar)
  }
  postFillBars.sort((left, right) => compareIntradayInstants(left.eventAt, right.eventAt))
  const fillBasisPrice = Number(input.fillBasisPriceMicros) / 1_000_000
  const lastBar = postFillBars.at(-1)
  const prevBar = postFillBars.at(-2)
  const lastReturn =
    lastBar === undefined
      ? undefined
      : roundBps(
          computeDirectionalReturnBps(fillBasisPrice, lastBar.close, input.positionSide) -
            input.estimatedRoundTripFeeBps,
        )
  const prevReturn =
    prevBar === undefined
      ? 0
      : roundBps(
          computeDirectionalReturnBps(fillBasisPrice, prevBar.close, input.positionSide) -
            input.estimatedRoundTripFeeBps,
        )
  return {
    hasLatestMinuteBar,
    hasFutureIngestedSymbolBar,
    failedConfirmedByBars: lastReturn !== undefined && lastReturn < 0 && prevReturn < 0,
  }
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

export interface JevPositionExitConsultationInput {
  readonly cycle: AutonomousCycle
  readonly calendar: MarketHours
  readonly marketData: IntradayMarketDataService
  readonly hold: JevPositionHold
  readonly beforeMs: number
  readonly loadContextSnapshot?: (
    query: IntradaySnapshotQuery,
  ) => Effect.Effect<Option.Option<VerifiedStrategyMarketSnapshot>, OperationalError>
  readonly passDeadlineMs?: number
}

export interface PreparedJevPositionExitConsultation {
  readonly input: JevPositionExitConsultationInput
  readonly store: JevExitAdviceStore['Service']
  readonly client: JevClient['Service']
  readonly symbol: string
  readonly cycleId: string
  readonly sessionDate: JevPositionHold['evidence']['sessionDate']
  readonly protocol: JevPositionHold['evidence']['protocol']
  readonly portfolio: Extract<JevPositionHold['evidence']['portfolio'], { readonly purpose: JevPurpose.Manage }>
  readonly authorityGenerationHash: string
  readonly observedAt: string
  readonly entryDecisionHash: string
  readonly checkpointMinuteEndAt: string
  readonly position: {
    readonly cycleId: string
    readonly entryDecisionHash: string
    readonly symbol: string
    readonly checkpointMinuteEndAt: string
  }
  readonly safetyDeadlineMs: number
  readonly expiresAtMs: number
  readonly expiresAt: string
  readonly holdValidUntilMs: number
  readonly contextSnapshotId: string
  readonly facts: JevExitAdviceFacts
  readonly factsHash: string
  readonly request: JevRequest
  readonly requestHash: string
  readonly evaluation: ReturnType<typeof makeJevExitAdviceEvaluationRequest> extends Result.Result<infer T, unknown>
    ? T
    : never
}

const actionableZonePriorityRank = (zone: JevExitAdviceFacts['actionableZone']): number =>
  zone === 'FAILED_TRADE' ? 0 : zone === 'SUSTAINED_WINNER' ? 1 : 2

/**
 * Deterministic economic urgency ordering across concurrently prepared actionable exit consultations:
 * 1. `FAILED_TRADE` ahead of `SUSTAINED_WINNER` (protect downside capital before trimming winners)
 * 2. Within `FAILED_TRADE`: deeper drawdown (`netUnrealizedBps`) first
 * 3. Within `SUSTAINED_WINNER`: larger bar-confirmed giveback, then larger peak-to-mark giveback first
 * 4. Deterministic tie-breaker: symbol code-point order
 */
export const comparePreparedJevExitConsultations = (
  left: Pick<PreparedJevPositionExitConsultation, 'symbol' | 'facts'>,
  right: Pick<PreparedJevPositionExitConsultation, 'symbol' | 'facts'>,
): number => {
  const zoneDelta =
    actionableZonePriorityRank(left.facts.actionableZone) - actionableZonePriorityRank(right.facts.actionableZone)
  if (zoneDelta !== 0) return zoneDelta
  if (left.facts.actionableZone === 'FAILED_TRADE') {
    const drawdownDelta = left.facts.netUnrealizedBps - right.facts.netUnrealizedBps
    if (drawdownDelta !== 0) return drawdownDelta
  } else if (left.facts.actionableZone === 'SUSTAINED_WINNER') {
    const barGivebackDelta = (right.facts.barConfirmedGivebackBps ?? 0) - (left.facts.barConfirmedGivebackBps ?? 0)
    if (barGivebackDelta !== 0) return barGivebackDelta
    const leftPeak =
      left.facts.sustainedPeakFavorableExcursionBps ??
      left.facts.peakFavorableExcursionBps ??
      left.facts.netUnrealizedBps
    const rightPeak =
      right.facts.sustainedPeakFavorableExcursionBps ??
      right.facts.peakFavorableExcursionBps ??
      right.facts.netUnrealizedBps
    const peakGivebackDelta = rightPeak - right.facts.netUnrealizedBps - (leftPeak - left.facts.netUnrealizedBps)
    if (peakGivebackDelta !== 0) return peakGivebackDelta
  }
  return compareCodePoint(left.symbol, right.symbol)
}

export const prepareJevPositionExitConsultation = (input: JevPositionExitConsultationInput) =>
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
    const checkpointMinuteEndMs = parseUtcMillis(checkpointMinuteEndAt)
    const observedMs = parseUtcMillis(observedAt)
    const fillMs = parseUtcMillis(fill.occurredAt)
    const holdValidUntilMs = parseUtcMillis(hold.validUntil)
    if (
      checkpointMinuteEndMs === undefined ||
      observedMs === undefined ||
      fillMs === undefined ||
      holdValidUntilMs === undefined
    )
      return
    const store = yield* Effect.serviceOption(JevExitAdviceStore)
    const client = yield* Effect.serviceOption(JevClient)
    if (Option.isNone(store) || Option.isNone(client)) return
    const position = { cycleId, entryDecisionHash, symbol, checkpointMinuteEndAt }
    const { entryPlan, exitAt } = yield* Effect.fromResult(validateJevPositionEvidence(hold.evidence))
    const phaseCloseMs = xenonPhaseCloseAtMs(protocol, entryPlan, calendar, sessionDate)
    const mandatoryAtMs = Math.min(input.beforeMs, Date.parse(exitAt), phaseCloseMs ?? Number.POSITIVE_INFINITY)
    if (!Number.isFinite(mandatoryAtMs) || mandatoryAtMs - observedMs < JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS) return
    // Preserve this position's horizon while reserving time for the earliest mandatory close.
    const safetyDeadlineMs = Math.min(mandatoryAtMs, input.passDeadlineMs ?? mandatoryAtMs)
    if (!Number.isFinite(safetyDeadlineMs)) return
    const effectiveExitAt = utcInstantFromEpochMillis(mandatoryAtMs)
    const expiresAtMs = observedMs + protocol.inferenceValidityMs
    const expiresAt = utcInstantFromEpochMillis(expiresAtMs)
    const remaining = (now: number) =>
      computeJevExitAdviceInferenceBudgetMs({
        protocolInferenceValidityMs: expiresAtMs - now,
        remainingHoldMs: safetyDeadlineMs - now,
        brokerFreshRemainingMs: holdValidUntilMs - now,
      })
    if (remaining(Date.parse(yield* currentUtcInstant)) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) return
    const { quote, snapshot: quoteSnapshot } = yield* Effect.fromResult(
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
    const observedWindows = getObservedWindows(store.value, marketData)
    const barsKey = barsEvidenceKey(quoteSnapshot.manifest)
    const windowKey =
      barsKey === null
        ? null
        : [
            cycleId,
            entryDecisionHash,
            symbol,
            mark.quoteState.positionSide,
            authorityGenerationHash,
            mark.quoteState.quantityAtoms,
            mark.quoteState.fillBasisPriceMicros,
            mark.quoteState.activeStopPriceMicros,
            mark.quoteState.profitLimitPriceMicros,
            fill.occurredAt,
            effectiveExitAt,
            checkpointMinuteEndAt,
            cycle.identity.strategyProtocolHash,
            jevExitAdvicePolicyHash,
            barsKey,
          ].join('|')
    if (windowKey !== null) {
      const cached = getCachedWindow(observedWindows, windowKey)
      if (cached !== undefined) {
        if (cached.validBeforeObservedMs !== null && observedMs >= cached.validBeforeObservedMs) {
          observedWindows.delete(windowKey)
        } else if (
          observedMs >= cached.validFromObservedMs &&
          cached.summary.estimatedRoundTripFeeBps === mark.quoteState.estimatedRoundTripFeeBps
        ) {
          const recheckedZone = recheckJevExitAdviceActionableZone(cached.summary, mark.quoteState)
          if (!isActionableExitAdviceZone(recheckedZone)) return
        }
      }
    }
    const history = yield* store.value.readPositionHistory(position)
    if (!isJevExitAdviceCooldownElapsed(history, checkpointMinuteEndAt)) return
    const query = yield* Effect.fromResult(
      jevObservationQuery(cycle, protocol, calendar, observedAt, JevPurpose.Manage, protocol.candidateSymbols),
    )
    if (query.rangeEndAt !== checkpointMinuteEndAt) return
    const context = yield* input.loadContextSnapshot !== undefined
      ? input.loadContextSnapshot(query)
      : loadIntradaySnapshot(marketData, query).pipe(Effect.timeoutOption(Duration.millis(750)))
    if (Option.isNone(context)) return
    if (
      context.value.manifest.rangeEndAt !== checkpointMinuteEndAt ||
      context.value.manifest.observedAt !== observedAt ||
      (context.value.manifest.candidateExclusions ?? []).some(
        (entry) => entry.symbol === symbol && entry.reason === 'not-ready',
      ) ||
      hasFutureAvailableStreamingRecord(context.value.manifest, observedMs)
    )
      return
    const facts = mark.withMarketContext(context.value)
    if (facts.postFillBarCount < JEV_EXIT_ADVICE_MIN_POST_FILL_BARS) return
    const inspection = inspectSymbolWindowBars({
      bars: context.value.bars,
      symbol,
      positionSide: mark.quoteState.positionSide,
      fillBasisPriceMicros: mark.quoteState.fillBasisPriceMicros,
      estimatedRoundTripFeeBps: facts.estimatedRoundTripFeeBps,
      firstFillMs: fillMs,
      observedAt,
      checkpointMinuteEndMs,
    })
    if (!inspection.hasLatestMinuteBar || inspection.hasFutureIngestedSymbolBar) return
    if (!isActionableExitAdviceZone(facts.actionableZone)) {
      if (windowKey !== null) {
        const pendingBarRevisions = pendingBarRevisionAvailableAtForSnapshot(context.value)
        if (pendingBarRevisions !== undefined) {
          const validBeforeObservedMs = pendingBarRevisions[symbol] ?? null
          if (validBeforeObservedMs === null || validBeforeObservedMs > observedMs) {
            setCachedWindow(observedWindows, windowKey, {
              summary: {
                postFillBarCount: facts.postFillBarCount,
                reachedSustainedWinner30bp: facts.reachedSustainedWinner30bp,
                effectivePeakNetBps: facts.sustainedPeakFavorableExcursionBps ?? facts.peakFavorableExcursionBps,
                barConfirmedGivebackBps: facts.barConfirmedGivebackBps,
                failedConfirmedByBars: inspection.failedConfirmedByBars,
                estimatedRoundTripFeeBps: facts.estimatedRoundTripFeeBps,
              },
              validFromObservedMs: observedMs,
              validBeforeObservedMs,
            })
          }
        }
      }
      return
    }
    if (windowKey !== null) observedWindows.delete(windowKey)
    if (remaining(Date.parse(yield* currentUtcInstant)) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) return

    const { request, requestHash } = yield* Effect.fromResult(buildJevExitAdviceRequest(facts))
    const factsHash = yield* Effect.fromResult(canonicalHashV1Result(facts))
    const contextSnapshotId = context.value.manifest.snapshotId
    const snapshotId = yield* Effect.fromResult(
      computeJevExitAdviceSnapshotId({ ...position, contextSnapshotId, factsHash }),
    )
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
    return {
      input,
      store: store.value,
      client: client.value,
      symbol,
      cycleId,
      sessionDate,
      protocol,
      portfolio,
      authorityGenerationHash,
      observedAt,
      entryDecisionHash,
      checkpointMinuteEndAt,
      position,
      safetyDeadlineMs,
      expiresAtMs,
      expiresAt,
      holdValidUntilMs,
      contextSnapshotId,
      facts,
      factsHash,
      request,
      requestHash,
      evaluation,
    } satisfies PreparedJevPositionExitConsultation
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

export const executeJevPositionExitConsultation = (prepared: PreparedJevPositionExitConsultation) =>
  Effect.gen(function* () {
    const {
      input: { hold, cycle, calendar, marketData },
      store,
      client,
      symbol,
      cycleId,
      sessionDate,
      protocol,
      portfolio,
      authorityGenerationHash,
      observedAt,
      entryDecisionHash,
      checkpointMinuteEndAt,
      position,
      safetyDeadlineMs,
      expiresAtMs,
      expiresAt,
      holdValidUntilMs,
      contextSnapshotId,
      facts,
      factsHash,
      request,
      requestHash,
      evaluation,
    } = prepared
    const remaining = (now: number) =>
      computeJevExitAdviceInferenceBudgetMs({
        protocolInferenceValidityMs: expiresAtMs - now,
        remainingHoldMs: safetyDeadlineMs - now,
        brokerFreshRemainingMs: holdValidUntilMs - now,
      })
    if (remaining(Date.parse(yield* currentUtcInstant)) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) return
    const claim = yield* store.claimRequest({ request: evaluation, entryDecisionHash, checkpointMinuteEndAt })
    if (claim !== 'CLAIMED') return
    const startedAt = yield* currentUtcInstant
    const budget = remaining(Date.parse(startedAt))
    const response =
      budget < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS
        ? Result.fail(new JevError({ failure: JevFailure.Request, message: 'Exit evidence expired before inference' }))
        : yield* client.evaluate(request, budget).pipe(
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
    yield* store.recordOutcome({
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
    if (Option.isNone(refreshed) || refreshed.value.manifest.observedAt !== exitObservedAt) return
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
          cycleId: prepared.cycleId,
          symbol: prepared.symbol,
          reason: cause._tag,
        }),
        Effect.as(undefined),
      ),
    ),
  )

export const consultJevPositionExit = (input: JevPositionExitConsultationInput) =>
  Effect.gen(function* () {
    const prepared = yield* prepareJevPositionExitConsultation(input)
    if (prepared === undefined) return
    return yield* executeJevPositionExitConsultation(prepared)
  })
