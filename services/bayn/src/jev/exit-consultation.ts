import { Context, Duration, Effect, Exit, Latch, Option, Redacted, Result, Schema } from 'effect'
import { compareCodePoint } from '../compare'
import type { AutonomousCycle } from '../cycle/model'
import { operationalError, type OperationalError } from '../errors'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import {
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
  type IntradayQuote,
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
import { authenticateJevResponse, decodeJevResponse, JevFailure, jevModel, JevResponseSchema } from './contract'
import {
  decideJevExit,
  jevProtectiveStopCrossed,
  JevExitReason,
  validateJevPositionEvidence,
  verifiedPositionQuote,
  xenonPhaseCloseAtMs,
} from './exit'
import { jevProfitTargetCrossed } from './profit-target'
import {
  buildJevExitAdviceRequest,
  computeJevExitAdviceInferenceBudgetMs,
  computeJevExitAdviceOptionalCutoffMs,
  computeJevExitAdviceSnapshotId,
  evaluateJevExitAdviceResponse,
  isExitAdviceSpreadWithinCap,
  isIncumbentExitAdviceFacts,
  isJevExitAdviceCooldownElapsed,
  JEV_EXIT_ADVICE_BROKER_SAFETY_RESERVE_MS,
  JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS,
  JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS,
  JEV_EXIT_ADVICE_MIN_POST_FILL_BARS,
  JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS,
  jevExitAdvicePolicyHash,
  JevExitAdviceStore,
  makeJevExitAdviceEvaluationReceipt,
  makeJevExitAdviceEvaluationRequest,
  makeJevExitAdviceResolution,
  prepareJevExitAdviceQuote,
  prewarmJevExitAdviceChart,
  resolveJevExitAdviceCheckpointSlot,
  validateSetupExitAdviceRequest,
  type ExitAdviceInferenceCompletion,
  type ExitAdviceStepDispatch,
  type JevExitAdviceDecision,
  type JevExitAdviceEvaluationReceipt,
  type JevExitAdviceEvaluationRequest,
  type JevExitAdviceEvidence,
  type JevExitAdviceExecutionFence,
  type JevExitAdviceFacts,
  type JevExitAdviceRecordedExit,
  type JevExitAdviceWindowBarSummary,
  type SetupExitAdviceEvidence,
  type SetupExitAdviceFacts,
} from './exit-advice'
import {
  deriveJevExitConsultationOutcome,
  recordJevExitConsultationActionTakenMetric,
  recordJevExitConsultationOutcomeMetric,
} from './exit-advice-reporting'
import type { JevPositionHold } from './hold'
import { JevPurpose } from './portfolio'
import { jevObservationQuery, jevPricingQuery } from './runtime'
import { jevSignalWindowEndMs } from './observation-query'
import {
  incumbentXenonServingPolicy,
  resolveExitControlsForExitPlanSource,
  type ExitAdviceJevRule,
} from './setups/incumbent'
import type { AnySetupDefinition, CompiledServingPolicy, ManagementRule, SetupWorkflowAdapter } from './setups/types'

const MAX_OBSERVED_WINDOWS = 128
const EXIT_ADVICE_READ_TIMEOUT = Duration.millis(750)
const MAX_CROSS_POD_CLOCK_SKEW_MS = 250

export interface ExitAdviceAsyncDispatchCollector {
  readonly canEnqueue: () => boolean
  readonly enqueue: (dispatch: ExitAdviceStepDispatch) => boolean
}

export const CurrentExitAdviceAsyncDispatcher = Context.Reference<ExitAdviceAsyncDispatchCollector | undefined>(
  '@proompteng/bayn/jev/exit-consultation/CurrentExitAdviceAsyncDispatcher',
  { defaultValue: () => undefined },
)

export const withExitAdviceAsyncDispatcher = <A, E, R>(
  dispatcher: ExitAdviceAsyncDispatchCollector,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => Effect.provideService(effect, CurrentExitAdviceAsyncDispatcher, dispatcher)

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

// Keep successful reads for this pass only. Effect shares in-flight work until the last
// waiter leaves and drops an interrupted load, so no caller owns another position's result.
export const makeJevExitContextLoader = (marketData: IntradayMarketDataService) => {
  const contexts = new Map<string, Effect.Effect<Option.Option<VerifiedStrategyMarketSnapshot>, OperationalError>>()
  return (query: IntradaySnapshotQuery) =>
    Effect.gen(function* () {
      const load = yield* Effect.cachedWithTTL(
        loadIntradaySnapshot(marketData, query).pipe(Effect.timeoutOption(EXIT_ADVICE_READ_TIMEOUT)),
        (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      )
      const key = JSON.stringify(query)
      const shared = contexts.get(key)
      if (shared !== undefined) return yield* shared
      contexts.set(key, load)
      return yield* load
    })
}

interface JevPositionExitConsultationInput {
  readonly cycle: AutonomousCycle
  readonly calendar: MarketHours
  readonly marketData: IntradayMarketDataService
  readonly hold: JevPositionHold
  readonly beforeMs: number
  readonly loadContextSnapshot: ReturnType<typeof makeJevExitContextLoader>
  readonly passDeadlineMs?: number
  readonly protectionCancelTarget?: { readonly intentId: string; readonly brokerOrderId: string }
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}

type ExitPriority = Pick<
  JevExitAdviceFacts,
  | 'symbol'
  | 'actionableZone'
  | 'netUnrealizedBps'
  | 'barConfirmedGivebackBps'
  | 'sustainedPeakFavorableExcursionBps'
  | 'peakFavorableExcursionBps'
>

const zonePriority = { FAILED_TRADE: 0, SUSTAINED_WINNER: 1, NEUTRAL: 2 } as const
const peakGiveback = (facts: ExitPriority) =>
  (facts.sustainedPeakFavorableExcursionBps ?? facts.peakFavorableExcursionBps ?? facts.netUnrealizedBps) -
  facts.netUnrealizedBps

export const compareJevExitUrgency = (left: ExitPriority, right: ExitPriority): number => {
  const zoneDelta = zonePriority[left.actionableZone] - zonePriority[right.actionableZone]
  if (zoneDelta !== 0) return zoneDelta
  if (left.actionableZone === 'FAILED_TRADE') {
    const drawdownDelta = left.netUnrealizedBps - right.netUnrealizedBps
    if (drawdownDelta !== 0) return drawdownDelta
  } else if (left.actionableZone === 'SUSTAINED_WINNER') {
    const barDelta = (right.barConfirmedGivebackBps ?? 0) - (left.barConfirmedGivebackBps ?? 0)
    if (barDelta !== 0) return barDelta
    const peakDelta = peakGiveback(right) - peakGiveback(left)
    if (peakDelta !== 0) return peakDelta
  }
  return compareCodePoint(left.symbol, right.symbol)
}

const validateRecoverableExitAdvice = (input: {
  readonly pendingExit: JevExitAdviceRecordedExit
  readonly cycleId: string
  readonly entryDecisionHash: string
  readonly authorityGenerationHash: string
  readonly symbol: string
  readonly expectedSide: 'LONG' | 'SHORT'
  readonly position: { readonly quantityAtoms: string; readonly averageEntryPriceMicros: string }
  readonly activeStopPriceMicros: string
  readonly profitLimitPriceMicros: string
  readonly firstFillOccurredAt: string
  readonly decisionDelaySeconds: number
  readonly inferenceValidityMs: number
  readonly mandatoryAtMs: number
  readonly safetyDeadlineMs: number
  readonly holdValidUntilMs: number
  readonly nowMs: number
  readonly quote: IntradayQuote
  readonly executablePriceMicros: bigint
  readonly entryLevels: Parameters<typeof jevProtectiveStopCrossed>[1]
  readonly portfolio: Parameters<typeof jevProfitTargetCrossed>[0]
  readonly managementRule: ManagementRule
  readonly exitRule: ExitAdviceJevRule
}):
  | { readonly status: 'DISCARD' }
  | { readonly status: 'AWAIT_CANCEL_PUBLICATION'; readonly optionalCutoffMs: number }
  | {
      readonly status: 'RECOVER'
      readonly optionalCutoffMs: number
      readonly request: JevExitAdviceEvaluationRequest
      readonly receipt: JevExitAdviceEvaluationReceipt
      readonly inference: Extract<JevExitAdviceEvaluationReceipt['outcome'], { status: 'RECEIVED' }>['inference']
      readonly contextSnapshotId: string | null
      readonly facts: JevExitAdviceFacts
      readonly factsHash: string
      readonly decision: JevExitAdviceDecision
    } => {
  const { pendingExit } = input
  if (pendingExit.actionStatus === 'CLOSING_INTENT_COMMITTED') return { status: 'DISCARD' }
  if (!isIncumbentExitAdviceFacts(pendingExit.facts)) return { status: 'DISCARD' }
  const { request, receipt } = pendingExit
  const facts = pendingExit.facts
  if (
    request.cycleId !== input.cycleId ||
    pendingExit.entryDecisionHash !== input.entryDecisionHash ||
    request.authorityGenerationHash !== input.authorityGenerationHash ||
    request.symbol !== input.symbol ||
    facts.symbol !== input.symbol ||
    facts.positionSide !== input.expectedSide ||
    facts.quantityAtoms !== input.position.quantityAtoms ||
    BigInt(input.position.quantityAtoms) === 0n ||
    facts.fillBasisPriceMicros !== input.position.averageEntryPriceMicros ||
    facts.activeStopPriceMicros !== input.activeStopPriceMicros ||
    facts.profitLimitPriceMicros !== input.profitLimitPriceMicros ||
    pendingExit.policyHash !== input.managementRule.policyHash ||
    request.request.model !== jevModel ||
    receipt.outcome.status !== 'RECEIVED'
  ) {
    return { status: 'DISCARD' }
  }
  const requestObservedMs = parseUtcMillis(request.observedAt)
  const requestExpiresMs = parseUtcMillis(request.expiresAt)
  if (
    requestObservedMs === undefined ||
    requestExpiresMs === undefined ||
    request.expiresAt !== utcInstantFromEpochMillis(requestObservedMs + input.inferenceValidityMs) ||
    input.mandatoryAtMs - requestObservedMs < JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS
  ) {
    return { status: 'DISCARD' }
  }
  const slot = resolveJevExitAdviceCheckpointSlot(
    input.firstFillOccurredAt,
    request.observedAt,
    input.decisionDelaySeconds,
  )
  if (slot === null || slot.checkpointMinuteEndAt !== pendingExit.checkpointMinuteEndAt) {
    return { status: 'DISCARD' }
  }
  const optionalCutoffMs = computeJevExitAdviceOptionalCutoffMs({
    expiresAtMs: requestExpiresMs,
    safetyDeadlineMs: input.safetyDeadlineMs,
    holdValidUntilMs: input.holdValidUntilMs,
  })
  if (input.nowMs >= optionalCutoffMs) return { status: 'DISCARD' }
  if (pendingExit.actionStatus === 'PROTECTION_CANCEL_ACCEPTED') {
    return { status: 'AWAIT_CANCEL_PUBLICATION', optionalCutoffMs }
  }
  const factsHash = canonicalHashV1Result(facts)
  if (Result.isFailure(factsHash) || factsHash.success !== pendingExit.factsHash) {
    return { status: 'DISCARD' }
  }
  const snapshotId = computeJevExitAdviceSnapshotId({
    cycleId: input.cycleId,
    entryDecisionHash: input.entryDecisionHash,
    symbol: input.symbol,
    checkpointMinuteEndAt: pendingExit.checkpointMinuteEndAt,
    contextSnapshotId: pendingExit.contextSnapshotId,
    factsHash: pendingExit.factsHash,
  })
  if (Result.isFailure(snapshotId) || snapshotId.success !== request.snapshotId) {
    return { status: 'DISCARD' }
  }
  const decision = input.exitRule.interpret(
    {
      request: request.request,
      requestHash: receipt.outcome.inference.requestHash,
      responseHash: receipt.outcome.inference.responseHash,
      response: receipt.outcome.inference.response,
    },
    facts,
  )
  if (decision.action !== 'EXIT' || decision.subreason !== pendingExit.subreason) {
    return { status: 'DISCARD' }
  }
  if (
    !isExitAdviceSpreadWithinCap(input.quote) ||
    !input.managementRule.stillApplies(facts, input.quote) ||
    jevProtectiveStopCrossed(input.executablePriceMicros, input.entryLevels, input.portfolio)
  ) {
    return { status: 'DISCARD' }
  }
  const profitCrossed = jevProfitTargetCrossed(input.portfolio, input.executablePriceMicros, input.symbol)
  if (Result.isFailure(profitCrossed) || profitCrossed.success) {
    return { status: 'DISCARD' }
  }
  return {
    status: 'RECOVER',
    optionalCutoffMs,
    request,
    receipt,
    inference: receipt.outcome.inference,
    contextSnapshotId: pendingExit.contextSnapshotId,
    facts,
    factsHash: pendingExit.factsHash,
    decision,
  }
}

const validateRecoverableSetupExitAdvice = (input: {
  readonly pendingExit: JevExitAdviceRecordedExit
  readonly cycleId: string
  readonly entryDecisionHash: string
  readonly authorityGenerationHash: string
  readonly symbol: string
  readonly expectedSide: 'LONG' | 'SHORT'
  readonly setupId: string
  readonly setupVersionHash: string
  readonly firstFillOccurredAt: string
  readonly decisionDelaySeconds: 1 | 2
  readonly inferenceValidityMs: number
  readonly mandatoryAtMs: number
  readonly safetyDeadlineMs: number
  readonly holdValidUntilMs: number
  readonly nowMs: number
  readonly quote: IntradayQuote
  readonly executablePriceMicros: bigint
  readonly entryLevels: Parameters<typeof jevProtectiveStopCrossed>[1]
  readonly portfolio: Parameters<typeof jevProfitTargetCrossed>[0]
  readonly workflow: SetupWorkflowAdapter<unknown, unknown>
}):
  | { readonly status: 'DISCARD' }
  | { readonly status: 'AWAIT_CANCEL_PUBLICATION'; readonly optionalCutoffMs: number }
  | {
      readonly status: 'RECOVER'
      readonly optionalCutoffMs: number
      readonly request: JevExitAdviceEvaluationRequest
      readonly receipt: JevExitAdviceEvaluationReceipt
      readonly inference: Extract<JevExitAdviceEvaluationReceipt['outcome'], { status: 'RECEIVED' }>['inference']
      readonly acceptedAdvice: SetupExitAdviceEvidence
      readonly acceptedSubreason: 'FAILED_THESIS'
    } => {
  const { pendingExit, workflow } = input
  if (pendingExit.actionStatus === 'CLOSING_INTENT_COMMITTED') return { status: 'DISCARD' }
  if (isIncumbentExitAdviceFacts(pendingExit.facts)) return { status: 'DISCARD' }
  const { request, receipt, facts } = pendingExit
  if (
    request.cycleId !== input.cycleId ||
    pendingExit.entryDecisionHash !== input.entryDecisionHash ||
    request.authorityGenerationHash !== input.authorityGenerationHash ||
    request.symbol !== input.symbol ||
    facts['symbol'] !== input.symbol ||
    (facts['positionSide'] ?? facts['direction']) !== input.expectedSide ||
    pendingExit.policyHash !== workflow.managementPolicyHash ||
    pendingExit.subreason !== 'FAILED_THESIS' ||
    request.request.model !== jevModel ||
    receipt.outcome.status !== 'RECEIVED'
  ) {
    return { status: 'DISCARD' }
  }
  const fillMs = parseUtcMillis(input.firstFillOccurredAt)
  const cpMs = parseUtcMillis(pendingExit.checkpointMinuteEndAt)
  const requestObservedMs = parseUtcMillis(request.observedAt)
  const requestExpiresMs = parseUtcMillis(request.expiresAt)
  const delayMs = input.decisionDelaySeconds * 1000
  if (
    fillMs === undefined ||
    cpMs === undefined ||
    requestObservedMs === undefined ||
    requestExpiresMs === undefined ||
    request.expiresAt !== utcInstantFromEpochMillis(requestObservedMs + input.inferenceValidityMs) ||
    input.mandatoryAtMs - requestObservedMs < JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS ||
    !(fillMs < cpMs && cpMs - 60_000 >= fillMs && cpMs + delayMs <= requestObservedMs) ||
    jevSignalWindowEndMs(requestObservedMs, { decisionDelaySeconds: input.decisionDelaySeconds }) !== cpMs
  ) {
    return { status: 'DISCARD' }
  }
  const optionalCutoffMs = computeJevExitAdviceOptionalCutoffMs({
    expiresAtMs: requestExpiresMs,
    safetyDeadlineMs: input.safetyDeadlineMs,
    holdValidUntilMs: input.holdValidUntilMs,
  })
  if (input.nowMs >= optionalCutoffMs) return { status: 'DISCARD' }
  if (pendingExit.actionStatus === 'PROTECTION_CANCEL_ACCEPTED') {
    return { status: 'AWAIT_CANCEL_PUBLICATION', optionalCutoffMs }
  }
  const factsHash = canonicalHashV1Result(facts)
  if (Result.isFailure(factsHash) || factsHash.success !== pendingExit.factsHash) {
    return { status: 'DISCARD' }
  }
  const snapshotId = computeJevExitAdviceSnapshotId({
    cycleId: input.cycleId,
    entryDecisionHash: input.entryDecisionHash,
    symbol: input.symbol,
    checkpointMinuteEndAt: pendingExit.checkpointMinuteEndAt,
    contextSnapshotId: pendingExit.contextSnapshotId,
    factsHash: pendingExit.factsHash,
  })
  if (Result.isFailure(snapshotId) || snapshotId.success !== request.snapshotId) {
    return { status: 'DISCARD' }
  }
  const decodedFacts = workflow.decodeManagementFacts(facts)
  if (Result.isFailure(decodedFacts)) return { status: 'DISCARD' }
  const rebuilt = workflow.presentManagementExit(decodedFacts.success)
  if (
    Result.isFailure(rebuilt) ||
    rebuilt.success.requestHash !== request.requestHash ||
    !canonicalJsonEqualV1(rebuilt.success.request, request.request)
  ) {
    return { status: 'DISCARD' }
  }
  const decodedResponse = decodeJevResponse(request.request, receipt.outcome.inference.response)
  if (Result.isFailure(decodedResponse)) return { status: 'DISCARD' }
  const responseHash = canonicalHashV1Result(decodedResponse.success)
  if (
    Result.isFailure(responseHash) ||
    receipt.outcome.inference.requestHash !== request.requestHash ||
    receipt.outcome.inference.responseHash !== responseHash.success
  ) {
    return { status: 'DISCARD' }
  }
  const authenticated = authenticateJevResponse(request.requestHash, responseHash.success, decodedResponse.success)
  const decision = workflow.interpretManagementExit(
    {
      request: request.request,
      requestHash: receipt.outcome.inference.requestHash,
      responseHash: receipt.outcome.inference.responseHash,
      response: authenticated,
    },
    decodedFacts.success,
  )
  if (decision.action !== 'EXIT') {
    return { status: 'DISCARD' }
  }
  if (
    !isExitAdviceSpreadWithinCap(input.quote) ||
    jevProtectiveStopCrossed(input.executablePriceMicros, input.entryLevels, input.portfolio)
  ) {
    return { status: 'DISCARD' }
  }
  const profitCrossed = jevProfitTargetCrossed(input.portfolio, input.executablePriceMicros, input.symbol)
  if (Result.isFailure(profitCrossed) || profitCrossed.success) {
    return { status: 'DISCARD' }
  }
  const acceptedAdvice: SetupExitAdviceEvidence = {
    schemaVersion: 'bayn.jev-setup-exit-advice.v1',
    cycleId: input.cycleId,
    entryDecisionHash: input.entryDecisionHash,
    authorityGenerationHash: input.authorityGenerationHash,
    symbol: input.symbol,
    positionSide: input.expectedSide,
    setupId: input.setupId,
    setupVersionHash: input.setupVersionHash,
    factsObservedAt: request.observedAt,
    checkpointMinuteEndAt: pendingExit.checkpointMinuteEndAt,
    contextSnapshotId: pendingExit.contextSnapshotId,
    facts,
    factsHash: pendingExit.factsHash,
    request: request.request,
    requestHash: request.requestHash,
    requestId: request.requestId,
    inference: receipt.outcome.inference,
    receiptHash: receipt.receiptHash,
    policyHash: workflow.managementPolicyHash,
    decision: {
      action: 'EXIT',
      subreason: 'FAILED_THESIS',
      reason: decision.reason,
      requestHash: decision.requestHash,
      responseHash: decision.responseHash,
    },
  }
  return {
    status: 'RECOVER',
    optionalCutoffMs,
    request,
    receipt,
    inference: receipt.outcome.inference,
    acceptedAdvice,
    acceptedSubreason: 'FAILED_THESIS',
  }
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
    const {
      entryPlan,
      exitAt,
      position: heldPosition,
    } = yield* Effect.fromResult(validateJevPositionEvidence(hold.evidence))
    const activePolicy = input.servingPolicy ?? incumbentXenonServingPolicy
    const entrySource = entryPlan.levels.source
    const resolvedControls = Result.try({
      try: () => resolveExitControlsForExitPlanSource(entrySource, activePolicy),
      catch: (cause) => cause,
    })
    if (Result.isFailure(resolvedControls)) return
    const exitControls = resolvedControls.success
    const isWorkflow = exitControls.kind === 'WORKFLOW'
    const observedMs = parseUtcMillis(observedAt)
    const fillMs = parseUtcMillis(fill.occurredAt)
    const holdValidUntilMs = parseUtcMillis(hold.validUntil)
    if (observedMs === undefined || fillMs === undefined || holdValidUntilMs === undefined) return
    let checkpointMinuteEndAt: string
    let checkpointMinuteEndMs: number
    if (isWorkflow) {
      checkpointMinuteEndMs = jevSignalWindowEndMs(observedMs, { decisionDelaySeconds: protocol.decisionDelaySeconds })
      if (checkpointMinuteEndMs <= fillMs || checkpointMinuteEndMs - 60_000 < fillMs) return
      checkpointMinuteEndAt = utcInstantFromEpochMillis(checkpointMinuteEndMs)
    } else {
      const slot = resolveJevExitAdviceCheckpointSlot(fill.occurredAt, observedAt, protocol.decisionDelaySeconds)
      if (slot === null) return
      checkpointMinuteEndAt = slot.checkpointMinuteEndAt
      const parsedCp = parseUtcMillis(checkpointMinuteEndAt)
      if (parsedCp === undefined) return
      checkpointMinuteEndMs = parsedCp
    }
    const store = yield* Effect.serviceOption(JevExitAdviceStore)
    const client = yield* Effect.serviceOption(JevClient)
    if (Option.isNone(store)) return
    const position = { cycleId, entryDecisionHash, symbol, checkpointMinuteEndAt }
    const phaseCloseMs = xenonPhaseCloseAtMs(protocol, entryPlan, calendar, sessionDate)
    const mandatoryAtMs = Math.min(input.beforeMs, Date.parse(exitAt), phaseCloseMs ?? Number.POSITIVE_INFINITY)
    // Allow [110s, 120s) only to recover a previously accepted EXIT within its 10s validity window;
    // new consultations strictly require >= 120s remaining below.
    const minimumRemainingMs = JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS - protocol.inferenceValidityMs
    if (!Number.isFinite(mandatoryAtMs) || mandatoryAtMs - observedMs < minimumRemainingMs) return
    const canStartNewConsultation = mandatoryAtMs - observedMs >= JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS
    // Preserve this position's horizon while reserving time for the earliest mandatory close.
    const safetyDeadlineMs = Math.min(mandatoryAtMs, input.passDeadlineMs ?? mandatoryAtMs)
    if (!Number.isFinite(safetyDeadlineMs)) return
    const passOptionalCutoffMs = Math.min(
      safetyDeadlineMs - JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS,
      holdValidUntilMs - JEV_EXIT_ADVICE_BROKER_SAFETY_RESERVE_MS,
    )
    const effectiveExitAt = utcInstantFromEpochMillis(mandatoryAtMs)
    const expiresAtMs = observedMs + protocol.inferenceValidityMs
    const expiresAt = utcInstantFromEpochMillis(expiresAtMs)
    const optionalCutoffMs = computeJevExitAdviceOptionalCutoffMs({
      expiresAtMs,
      safetyDeadlineMs,
      holdValidUntilMs,
    })
    const remaining = (now: number) =>
      computeJevExitAdviceInferenceBudgetMs({
        protocolInferenceValidityMs: expiresAtMs - now,
        remainingHoldMs: safetyDeadlineMs - now,
        brokerFreshRemainingMs: holdValidUntilMs - now,
      })
    const initialNowMs = Date.parse(yield* currentUtcInstant)
    if (initialNowMs >= passOptionalCutoffMs) return
    const short = isShortExitPlan(entryPlan)
    const {
      quote,
      snapshot: quoteSnapshot,
      bid,
      ask,
    } = yield* Effect.fromResult(
      verifiedPositionQuote({ ...hold.evidence, symbol, ...(short ? { positionSide: 'SHORT' as const } : {}) }, source),
    )
    const executablePriceMicros = short ? ask : bid
    if (!isExitAdviceSpreadWithinCap(quote)) return

    let mark: ReturnType<typeof prepareJevExitAdviceQuote> extends Result.Result<infer A, infer _E>
      ? A | undefined
      : never
    let observedWindows: ReturnType<typeof getObservedWindows> | undefined
    let windowKey: string | null = null
    if (!isWorkflow) {
      mark = yield* Effect.fromResult(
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
      observedWindows = getObservedWindows(store.value, marketData)
      const barsKey = barsEvidenceKey(quoteSnapshot.manifest)
      windowKey =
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
              exitControls.management.ruleId,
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
            const recheckedZone = exitControls.management.recheckCachedZone(cached.summary, mark.quoteState)
            if (!exitControls.management.isActionableZone(recheckedZone)) return
          }
        }
      }
    }
    const historyReadNowMs = Date.parse(yield* currentUtcInstant)
    const historyTimeoutMs = Math.min(
      Duration.toMillis(EXIT_ADVICE_READ_TIMEOUT),
      Math.max(1, passOptionalCutoffMs - historyReadNowMs),
    )
    if (historyReadNowMs >= passOptionalCutoffMs) return
    const history = yield* store.value
      .readPositionHistory({
        ...position,
        observedAt,
        ...(input.protectionCancelTarget === undefined ? {} : { protectionCancelTarget: input.protectionCancelTarget }),
        timeoutMs: historyTimeoutMs,
      })
      .pipe(Effect.timeoutOption(Duration.millis(historyTimeoutMs)))
    if (Option.isNone(history)) {
      yield* Effect.logWarning('Jev exit history read timed out').pipe(
        Effect.annotateLogs({ cycleId, symbol, checkpointMinuteEndAt }),
      )
      return
    }
    if (history.value.pendingExit !== undefined) {
      const recoveryNowMs = Date.parse(yield* currentUtcInstant)
      const recordedPosition = {
        ...position,
        checkpointMinuteEndAt: history.value.pendingExit.checkpointMinuteEndAt,
      }
      if (exitControls.kind === 'WORKFLOW') {
        if (!('setup' in entrySource) || entrySource.setup !== 'SETUP_POLICY') return
        const recovery = validateRecoverableSetupExitAdvice({
          pendingExit: history.value.pendingExit,
          cycleId,
          entryDecisionHash,
          authorityGenerationHash,
          symbol,
          expectedSide: short ? 'SHORT' : 'LONG',
          setupId: entrySource.setupId,
          setupVersionHash: entrySource.setupVersionHash,
          firstFillOccurredAt: fill.occurredAt,
          decisionDelaySeconds: protocol.decisionDelaySeconds,
          inferenceValidityMs: protocol.inferenceValidityMs,
          mandatoryAtMs,
          safetyDeadlineMs,
          holdValidUntilMs,
          nowMs: recoveryNowMs,
          quote,
          executablePriceMicros,
          entryLevels: entryPlan.levels,
          portfolio,
          workflow: exitControls.workflow,
        })
        const workflowUrgencyFacts: ExitPriority = {
          symbol,
          actionableZone: 'FAILED_TRADE',
          netUnrealizedBps: 0,
          barConfirmedGivebackBps: null,
          sustainedPeakFavorableExcursionBps: null,
          peakFavorableExcursionBps: null,
        }
        if (recovery.status === 'AWAIT_CANCEL_PUBLICATION') {
          return {
            mode: 'AWAIT_CANCEL_PUBLICATION' as const,
            input,
            store: store.value,
            portfolio,
            position: recordedPosition,
            safetyDeadlineMs,
            optionalCutoffMs: recovery.optionalCutoffMs,
            remaining,
            urgencyFacts: workflowUrgencyFacts,
          }
        }
        if (recovery.status === 'RECOVER') {
          return {
            mode: 'RECOVER' as const,
            input,
            store: store.value,
            portfolio,
            position: recordedPosition,
            safetyDeadlineMs,
            optionalCutoffMs: recovery.optionalCutoffMs,
            remaining,
            evaluation: recovery.request,
            urgencyFacts: workflowUrgencyFacts,
            acceptedAdvice: recovery.acceptedAdvice,
            acceptedSubreason: recovery.acceptedSubreason,
          }
        }
      } else {
        const recovery = validateRecoverableExitAdvice({
          pendingExit: history.value.pendingExit,
          cycleId,
          entryDecisionHash,
          authorityGenerationHash,
          symbol,
          expectedSide: short ? 'SHORT' : 'LONG',
          position: heldPosition,
          activeStopPriceMicros: portfolio.be30Command?.stopPriceMicros ?? entryPlan.levels.stopPriceMicros,
          profitLimitPriceMicros: entryPlan.levels.profitLimitPriceMicros,
          firstFillOccurredAt: fill.occurredAt,
          decisionDelaySeconds: protocol.decisionDelaySeconds,
          inferenceValidityMs: protocol.inferenceValidityMs,
          mandatoryAtMs,
          safetyDeadlineMs,
          holdValidUntilMs,
          nowMs: recoveryNowMs,
          quote,
          executablePriceMicros,
          entryLevels: entryPlan.levels,
          portfolio,
          managementRule: exitControls.management,
          exitRule: exitControls.exit,
        })
        if (recovery.status === 'AWAIT_CANCEL_PUBLICATION') {
          return {
            mode: 'AWAIT_CANCEL_PUBLICATION' as const,
            input,
            store: store.value,
            portfolio,
            position: recordedPosition,
            safetyDeadlineMs,
            optionalCutoffMs: recovery.optionalCutoffMs,
            remaining,
            urgencyFacts: (isIncumbentExitAdviceFacts(history.value.pendingExit.facts)
              ? history.value.pendingExit.facts
              : {
                  symbol,
                  actionableZone: 'FAILED_TRADE' as const,
                  netUnrealizedBps: 0,
                  barConfirmedGivebackBps: null,
                  sustainedPeakFavorableExcursionBps: null,
                  peakFavorableExcursionBps: null,
                }) satisfies ExitPriority,
          }
        }
        if (recovery.status === 'RECOVER') {
          return {
            mode: 'RECOVER' as const,
            input,
            store: store.value,
            portfolio,
            position: recordedPosition,
            safetyDeadlineMs,
            optionalCutoffMs: recovery.optionalCutoffMs,
            remaining,
            evaluation: recovery.request,
            urgencyFacts: recovery.facts as ExitPriority,
            acceptedAdvice: {
              schemaVersion: 'bayn.jev-exit-advice.v1' as const,
              ...recordedPosition,
              authorityGenerationHash: recovery.request.authorityGenerationHash,
              positionSide: recovery.facts.positionSide,
              factsObservedAt: recovery.request.observedAt,
              contextSnapshotId: recovery.contextSnapshotId,
              facts: recovery.facts,
              request: recovery.request.request,
              requestHash: recovery.request.requestHash,
              requestId: recovery.request.requestId,
              inference: recovery.inference,
              receiptHash: recovery.receipt.receiptHash,
              policyHash: jevExitAdvicePolicyHash,
              decision: recovery.decision,
            },
            acceptedSubreason: recovery.decision.subreason,
          }
        }
      }
    }
    if (Option.isNone(client) || !canStartNewConsultation) return
    if (remaining(Date.parse(yield* currentUtcInstant)) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) return
    if (!isJevExitAdviceCooldownElapsed(history.value, checkpointMinuteEndAt)) return
    const query = yield* Effect.fromResult(
      jevObservationQuery(cycle, protocol, calendar, observedAt, JevPurpose.Manage, protocol.candidateSymbols),
    )
    if (query.rangeEndAt !== checkpointMinuteEndAt) return
    const contextNowMs = Date.parse(yield* currentUtcInstant)
    const contextSlackMs = optionalCutoffMs - contextNowMs - JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS
    if (contextSlackMs <= 0) return
    const context = yield* input
      .loadContextSnapshot(query)
      .pipe(
        Effect.timeoutOption(Duration.millis(Math.min(Duration.toMillis(EXIT_ADVICE_READ_TIMEOUT), contextSlackMs))),
      )
    if (Option.isNone(context) || Option.isNone(context.value)) return
    const contextSnapshot = context.value.value
    if (
      contextSnapshot.manifest.rangeEndAt !== checkpointMinuteEndAt ||
      contextSnapshot.manifest.observedAt !== observedAt ||
      (contextSnapshot.manifest.candidateExclusions ?? []).some(
        (entry) => entry.symbol === symbol && entry.reason === 'not-ready',
      ) ||
      hasFutureAvailableStreamingRecord(contextSnapshot.manifest, observedMs)
    ) {
      return
    }
    const contextSnapshotId = contextSnapshot.manifest.snapshotId

    if (exitControls.kind === 'WORKFLOW') {
      if (!('setup' in entrySource) || entrySource.setup !== 'SETUP_POLICY') return
      const checkpoint = exitControls.workflow.evaluateManagementCheckpoint({
        symbol,
        direction: short ? 'SHORT' : 'LONG',
        tag: entrySource.tag,
        openedAt: fill.occurredAt,
        fillPriceMicros: heldPosition.averageEntryPriceMicros,
        maximumHoldExitAt: effectiveExitAt,
        maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
        decisionDelaySeconds: protocol.decisionDelaySeconds,
        observedAt,
        calendar,
        bars: contextSnapshot.bars.map((bar) => ({
          symbol: bar.symbol,
          eventAt: bar.eventAt,
          ingestedAt: bar.ingestedAt,
          channel: bar.channel,
          final: bar.final,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
          ...(bar.sourceOffset === undefined ? {} : { sourceOffset: bar.sourceOffset }),
        })),
        quote: {
          symbol: quote.symbol,
          eventAt: quote.eventAt,
          ingestedAt: quote.ingestedAt,
          bidPrice: quote.bidPrice,
          askPrice: quote.askPrice,
          bidSize: quote.bidSize,
          askSize: quote.askSize,
        },
        ...(entrySource.state === undefined ? {} : { positionSourceMeta: entrySource.state }),
      })
      if (checkpoint.kind !== 'CHECKPOINT') return
      if (remaining(Date.parse(yield* currentUtcInstant)) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) return
      const { request, requestHash } = yield* Effect.fromResult(
        exitControls.workflow.presentManagementExit(checkpoint.facts),
      )
      const snapshotId = yield* Effect.fromResult(
        computeJevExitAdviceSnapshotId({ ...position, contextSnapshotId, factsHash: checkpoint.factsHash }),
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
          validateRequest: (req) => validateSetupExitAdviceRequest(req, symbol).pipe(Result.map(() => undefined)),
        }),
      )
      const workflow = exitControls.workflow
      const setupId = entrySource.setupId
      const setupVersionHash = entrySource.setupVersionHash
      const positionSide = short ? ('SHORT' as const) : ('LONG' as const)
      return {
        mode: 'CONSULT' as const,
        input,
        store: store.value,
        client: client.value,
        portfolio,
        position,
        safetyDeadlineMs,
        optionalCutoffMs,
        remaining,
        contextSnapshotId,
        factsHash: checkpoint.factsHash,
        policyHash: workflow.managementPolicyHash,
        evaluation,
        asyncDispatch: undefined as ExitAdviceStepDispatch | undefined,
        urgencyFacts: {
          symbol,
          actionableZone: 'FAILED_TRADE' as const,
          netUnrealizedBps: 0,
          barConfirmedGivebackBps: null,
          sustainedPeakFavorableExcursionBps: null,
          peakFavorableExcursionBps: null,
        } satisfies ExitPriority,
        persistExtraOnExit: { contextSnapshotId, facts: checkpoint.facts as SetupExitAdviceFacts },
        interpret: (inference: {
          readonly requestHash: string
          readonly responseHash: string
          readonly response: unknown
        }) => {
          const decision = workflow.interpretManagementExit(
            {
              request,
              requestHash: inference.requestHash,
              responseHash: inference.responseHash,
              response: inference.response,
            },
            checkpoint.facts,
          )
          const subreason = decision.action === 'EXIT' ? ('FAILED_THESIS' as const) : null
          return {
            action: decision.action,
            subreason,
            reason: decision.reason,
            requestHash: decision.requestHash,
            responseHash: decision.responseHash,
          }
        },
        buildAdvice: (params: {
          readonly inference: Extract<JevExitAdviceEvaluationReceipt['outcome'], { status: 'RECEIVED' }>['inference']
          readonly receiptHash: string
          readonly decision: {
            readonly action: 'EXIT' | 'HOLD'
            readonly subreason: 'FAILED_THESIS' | null
            readonly reason?: string
            readonly requestHash?: string
            readonly responseHash?: string
          }
        }) => ({
          schemaVersion: 'bayn.jev-setup-exit-advice.v1' as const,
          ...position,
          authorityGenerationHash,
          positionSide,
          setupId,
          setupVersionHash,
          factsObservedAt: observedAt,
          contextSnapshotId,
          facts: checkpoint.facts,
          factsHash: checkpoint.factsHash,
          request,
          requestHash,
          requestId: evaluation.requestId,
          inference: params.inference,
          receiptHash: params.receiptHash,
          policyHash: workflow.managementPolicyHash,
          decision: {
            action: 'EXIT' as const,
            subreason: 'FAILED_THESIS' as const,
            reason: params.decision.reason ?? 'EXIT',
            requestHash: params.decision.requestHash ?? requestHash,
            responseHash: params.decision.responseHash ?? params.inference.responseHash,
          },
        }),
      }
    }

    const facts = mark!.withMarketContext(contextSnapshot)
    if (facts.postFillBarCount < JEV_EXIT_ADVICE_MIN_POST_FILL_BARS) return
    const inspection = inspectSymbolWindowBars({
      bars: contextSnapshot.bars,
      symbol,
      positionSide: mark!.quoteState.positionSide,
      fillBasisPriceMicros: mark!.quoteState.fillBasisPriceMicros,
      estimatedRoundTripFeeBps: facts.estimatedRoundTripFeeBps,
      firstFillMs: fillMs,
      observedAt,
      checkpointMinuteEndMs,
    })
    if (!inspection.hasLatestMinuteBar || inspection.hasFutureIngestedSymbolBar) return
    if (!exitControls.management.isActionableZone(facts.actionableZone)) {
      if (windowKey !== null && observedWindows !== undefined) {
        const pendingBarRevisions = pendingBarRevisionAvailableAtForSnapshot(contextSnapshot)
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
    if (windowKey !== null && observedWindows !== undefined) observedWindows.delete(windowKey)
    if (remaining(Date.parse(yield* currentUtcInstant)) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) return

    const exitRule = exitControls.exit
    yield* prewarmJevExitAdviceChart(facts)
    const { request, requestHash } = yield* Effect.fromResult(exitRule.present(facts))
    const factsHash = yield* Effect.fromResult(canonicalHashV1Result(facts))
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
    const asyncDispatch: ExitAdviceStepDispatch = {
      schemaVersion: 'bayn.exit-advice-step-dispatch.v1',
      cycleId,
      entryDecisionHash,
      authorityGenerationHash,
      symbol,
      checkpointMinuteEndAt,
      observedAt,
      requestId: evaluation.requestId,
      requestHash: evaluation.requestHash,
      expiresAt: evaluation.expiresAt,
      optionalCutoffAt: utcInstantFromEpochMillis(optionalCutoffMs),
      safetyDeadlineAt: utcInstantFromEpochMillis(safetyDeadlineMs),
      holdValidUntil: hold.validUntil,
      contextSnapshotId,
      factsHash,
      policyHash: jevExitAdvicePolicyHash,
      facts,
    }
    return {
      mode: 'CONSULT' as const,
      input,
      store: store.value,
      client: client.value,
      portfolio,
      position,
      safetyDeadlineMs,
      optionalCutoffMs,
      remaining,
      contextSnapshotId,
      factsHash,
      policyHash: jevExitAdvicePolicyHash,
      evaluation,
      asyncDispatch,
      urgencyFacts: facts as ExitPriority,
      persistExtraOnExit: { contextSnapshotId, facts },
      interpret: (inference: {
        readonly requestHash: string
        readonly responseHash: string
        readonly response: unknown
      }) =>
        exitRule.interpret(
          {
            request,
            requestHash: inference.requestHash,
            responseHash: inference.responseHash,
            response: inference.response,
          },
          facts,
        ),
      buildAdvice: (params: {
        readonly inference: Extract<JevExitAdviceEvaluationReceipt['outcome'], { status: 'RECEIVED' }>['inference']
        readonly receiptHash: string
        readonly decision: JevExitAdviceDecision
      }) => ({
        schemaVersion: 'bayn.jev-exit-advice.v1' as const,
        ...position,
        authorityGenerationHash,
        positionSide: facts.positionSide,
        factsObservedAt: observedAt,
        contextSnapshotId,
        facts,
        request,
        requestHash,
        requestId: evaluation.requestId,
        inference: params.inference,
        receiptHash: params.receiptHash,
        policyHash: jevExitAdvicePolicyHash,
        decision: params.decision,
      }),
    }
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

type PreparedExit = NonNullable<Effect.Success<ReturnType<typeof prepareJevPositionExitConsultation>>>

const preparedModePriority = {
  AWAIT_CANCEL_PUBLICATION: 0,
  RECOVER: 1,
  CONSULT: 2,
} as const

// Read concurrently but keep exactly one consumer for claims and broker actions. Rank all
// available positions before a slow sibling can consume the last usable quote or hold budget.
export const makeJevExitConsultationQueue = <A>(
  candidates: readonly A[],
  toInput: (candidate: A) => JevPositionExitConsultationInput,
) =>
  Effect.gen(function* () {
    const changed = yield* Latch.make()
    const ready: { candidate: A; prepared: PreparedExit }[] = []
    let complete: Exit.Exit<void> | undefined
    yield* Effect.forEach(
      candidates,
      (candidate) =>
        Effect.gen(function* () {
          const prepared = yield* prepareJevPositionExitConsultation(toInput(candidate))
          if (prepared === undefined) return
          ready.push({ candidate, prepared })
          yield* changed.open
        }),
      { concurrency: 4, discard: true },
    ).pipe(
      Effect.onExit((exit) => {
        complete = exit
        return changed.open
      }),
      Effect.forkScoped,
    )
    const next = Effect.gen(function* () {
      while (true) {
        yield* changed.close
        if (complete !== undefined) {
          yield* complete
          break
        }
        if (ready.length === 0) {
          yield* changed.await
          continue
        }
        const now = Date.parse(yield* currentUtcInstant)
        // Reserve one read interval for the claim/reprice, without spending either the broker
        // reserve or the minimum inference budget waiting for another position.
        const slack =
          Math.min(
            ...ready.map(({ prepared }) =>
              prepared.mode === 'CONSULT'
                ? Math.min(
                    prepared.remaining(now) - JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS,
                    prepared.input.beforeMs - now - JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS,
                  )
                : prepared.optionalCutoffMs - now,
            ),
          ) - Duration.toMillis(EXIT_ADVICE_READ_TIMEOUT)
        if (slack <= 0 || Option.isNone(yield* changed.await.pipe(Effect.timeoutOption(Duration.millis(slack))))) break
      }
      return ready
        .sort(
          (a, b) =>
            compareJevExitUrgency(a.prepared.urgencyFacts, b.prepared.urgencyFacts) ||
            preparedModePriority[a.prepared.mode] - preparedModePriority[b.prepared.mode],
        )
        .shift()
    })
    return { next }
  })

export const executeJevPositionExitConsultation = (prepared: PreparedExit) =>
  Effect.gen(function* () {
    if (prepared.mode === 'AWAIT_CANCEL_PUBLICATION') return
    const {
      input: { hold, cycle, calendar, marketData, servingPolicy },
      portfolio,
      position,
      optionalCutoffMs,
      evaluation,
    } = prepared
    const { protocol, sessionDate } = hold.evidence
    const { cycleId, symbol, entryDecisionHash, checkpointMinuteEndAt } = position
    const { expiresAt, request, requestHash } = evaluation
    let acceptedAdvice: JevExitAdviceEvidence | SetupExitAdviceEvidence
    let acceptedSubreason: 'FAILED_THESIS' | 'PROTECT_WINNER' | null = null
    if (prepared.mode === 'RECOVER') {
      acceptedSubreason = prepared.acceptedSubreason
      acceptedAdvice = prepared.acceptedAdvice
    } else {
      const { store, client, remaining, factsHash, policyHash, persistExtraOnExit, asyncDispatch } = prepared
      const asyncDispatcher = yield* CurrentExitAdviceAsyncDispatcher
      if (asyncDispatcher !== undefined && asyncDispatch !== undefined && !asyncDispatcher.canEnqueue()) {
        return
      }
      const preClaimNowMs = Date.parse(yield* currentUtcInstant)
      if (preClaimNowMs >= optionalCutoffMs || remaining(preClaimNowMs) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) {
        yield* recordJevExitConsultationOutcomeMetric('EXPIRED', null)
        return
      }
      if (asyncDispatcher !== undefined && asyncDispatch !== undefined && asyncDispatcher.enqueue(asyncDispatch)) {
        yield* Effect.logInfo('Jev position consultation dispatched asynchronously').pipe(
          Effect.annotateLogs({
            cycleId,
            symbol,
            checkpointMinuteEndAt,
            requestId: evaluation.requestId,
            expiresAt,
          }),
        )
        return
      }
      const claimTimeoutMs = Math.max(
        1,
        Math.min(Duration.toMillis(EXIT_ADVICE_READ_TIMEOUT), optionalCutoffMs - preClaimNowMs),
      )
      const claim = yield* store.claimRequest({
        request: evaluation,
        entryDecisionHash,
        checkpointMinuteEndAt,
        timeoutMs: claimTimeoutMs,
      })
      if (claim !== 'CLAIMED') {
        yield* recordJevExitConsultationOutcomeMetric('SKIPPED', null)
        return
      }
      const startedAt = yield* currentUtcInstant
      const startedMs = Date.parse(startedAt)
      const budget = startedMs >= optionalCutoffMs ? 0 : remaining(startedMs)
      const response =
        budget < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS
          ? Result.fail(
              new JevError({ failure: JevFailure.Request, message: 'Exit evidence expired before inference' }),
            )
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
      const decision = Result.isSuccess(response) ? prepared.interpret(response.success) : undefined
      const action = decision?.action ?? 'HOLD'
      const subreason = decision?.subreason ?? null
      // Never truncate recordOutcome by the optional cutoff: a paid response must be persisted durably.
      yield* store.recordOutcome({
        request: evaluation,
        receipt,
        resolution,
        entryDecisionHash,
        checkpointMinuteEndAt,
        factsHash,
        policyHash,
        action,
        subreason,
        ...(action === 'EXIT' && persistExtraOnExit !== undefined ? persistExtraOnExit : {}),
      })
      const derivedOutcome = yield* Effect.fromResult(
        deriveJevExitConsultationOutcome({
          request: evaluation,
          checkpointMinuteEndAt,
          receipt,
          evaluation: { requestId: evaluation.requestId, action, subreason },
          actionTaken: false,
        }),
      )
      yield* recordJevExitConsultationOutcomeMetric(derivedOutcome.outcome, derivedOutcome.httpStatus)
      yield* Effect.logInfo('Jev position consultation recorded').pipe(
        Effect.annotateLogs({
          cycleId,
          symbol,
          checkpointMinuteEndAt,
          requestId: evaluation.requestId,
          receiptHash: receipt.receiptHash,
          consultationOutcome: derivedOutcome.outcome,
          httpStatus: derivedOutcome.httpStatus,
          usageStatus: derivedOutcome.usageStatus,
          safeAction: action,
          action,
          subreason,
          outcome: Result.isFailure(response) ? response.failure.failure : 'RECEIVED',
        }),
      )
      if (Result.isFailure(response) || decision?.action !== 'EXIT') return
      acceptedSubreason = decision.subreason
      acceptedAdvice = prepared.buildAdvice({
        inference: response.success,
        receiptHash: receipt.receiptHash,
        decision: decision as never,
      }) as typeof acceptedAdvice
    }
    const exitObservedAt = yield* currentUtcInstant
    const exitObservedMs = Date.parse(exitObservedAt)
    if (exitObservedAt >= hold.validUntil || exitObservedAt >= expiresAt || exitObservedMs >= optionalCutoffMs) return
    const refreshTimeoutMs = Math.min(Duration.toMillis(EXIT_ADVICE_READ_TIMEOUT), optionalCutoffMs - exitObservedMs)
    if (refreshTimeoutMs <= 0) return
    const pricing = yield* Effect.fromResult(
      jevPricingQuery(cycle, protocol, calendar, exitObservedAt, [symbol], IntradaySnapshotPurpose.Liquidation),
    )
    const refreshed = yield* loadIntradaySnapshot(marketData, pricing).pipe(
      Effect.timeoutOption(Duration.millis(refreshTimeoutMs)),
    )
    if (Option.isNone(refreshed) || refreshed.value.manifest.observedAt !== exitObservedAt) return
    const rows = yield* Effect.fromResult(persistIntradayRecordRows(refreshed.value))
    const target = yield* Effect.fromResult(
      decideJevExit(
        {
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
            advice: acceptedAdvice,
          },
        },
        servingPolicy === undefined ? undefined : { servingPolicy },
      ),
    )
    const now = yield* currentUtcInstant
    if (now >= hold.validUntil || now >= target.commitDeadlineAt || Date.parse(now) >= optionalCutoffMs) return
    if (acceptedSubreason !== null) {
      yield* recordJevExitConsultationActionTakenMetric(acceptedSubreason)
    }
    return target
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning('Jev position consultation unavailable').pipe(
        Effect.annotateLogs({
          cycleId: prepared.position.cycleId,
          symbol: prepared.position.symbol,
          reason: cause._tag,
        }),
        Effect.as(undefined),
      ),
    ),
  )

/**
 * Stateless worker execution for an off-lock MANAGE exit-advice consultation.
 * Deterministically rebuilds the request, atomically claims durable one-spend ownership
 * (and verifies epoch/authority fences) in PostgreSQL BEFORE invoking Jev HTTP, and never
 * repeats a paid call or fabricates a HOLD receipt on ambiguity, duplication, or expiry.
 */
export const executeJevExitAdviceInference = (
  dispatch: ExitAdviceStepDispatch,
  options?: {
    readonly fence?: JevExitAdviceExecutionFence
  },
): Effect.Effect<ExitAdviceInferenceCompletion | null, OperationalError, JevExitAdviceStore | JevClient> =>
  Effect.gen(function* () {
    const store = yield* JevExitAdviceStore
    const client = yield* JevClient
    if (store.claimExecution === undefined) {
      return yield* operationalError({
        component: 'strategy',
        operation: 'jev-exit-advice',
        message: 'Async exit advice inference requires JevExitAdviceStore.claimExecution',
      })
    }
    if (dispatch.policyHash !== jevExitAdvicePolicyHash) {
      return null
    }
    const computedFactsHash = canonicalHashV1Result(dispatch.facts)
    if (Result.isFailure(computedFactsHash) || computedFactsHash.success !== dispatch.factsHash) {
      return null
    }
    const expectedSnapshotId = computeJevExitAdviceSnapshotId({
      cycleId: dispatch.cycleId,
      entryDecisionHash: dispatch.entryDecisionHash,
      symbol: dispatch.symbol,
      checkpointMinuteEndAt: dispatch.checkpointMinuteEndAt,
      contextSnapshotId: dispatch.contextSnapshotId,
      factsHash: dispatch.factsHash,
    })
    if (Result.isFailure(expectedSnapshotId)) {
      return null
    }
    yield* prewarmJevExitAdviceChart(dispatch.facts)
    const built = buildJevExitAdviceRequest(dispatch.facts)
    if (Result.isFailure(built) || built.success.requestHash !== dispatch.requestHash) {
      return null
    }
    const rebuiltEvaluation = makeJevExitAdviceEvaluationRequest({
      cycleId: dispatch.cycleId,
      authorityGenerationHash: dispatch.authorityGenerationHash,
      snapshotId: expectedSnapshotId.success,
      symbol: dispatch.symbol,
      observedAt: dispatch.observedAt,
      expiresAt: dispatch.expiresAt,
      requestHash: built.success.requestHash,
      request: built.success.request,
    })
    if (Result.isFailure(rebuiltEvaluation) || rebuiltEvaluation.success.requestId !== dispatch.requestId) {
      return null
    }
    const evaluation = rebuiltEvaluation.success
    const observedMs = parseUtcMillis(evaluation.observedAt)
    const expiresAtMs = parseUtcMillis(dispatch.expiresAt)
    const optionalCutoffMs = parseUtcMillis(dispatch.optionalCutoffAt)
    const safetyDeadlineMs = parseUtcMillis(dispatch.safetyDeadlineAt)
    const holdValidUntilMs = parseUtcMillis(dispatch.holdValidUntil)
    if (
      observedMs === undefined ||
      expiresAtMs === undefined ||
      optionalCutoffMs === undefined ||
      safetyDeadlineMs === undefined ||
      holdValidUntilMs === undefined
    ) {
      return null
    }
    const readNonSkewedClock = Effect.gen(function* () {
      let instant = yield* currentUtcInstant
      let ms = parseUtcMillis(instant)
      if (ms !== undefined && ms < observedMs) {
        const skewMs = observedMs - ms
        if (skewMs <= MAX_CROSS_POD_CLOCK_SKEW_MS && observedMs < expiresAtMs) {
          yield* Effect.sleep(Duration.millis(skewMs + 1))
          instant = yield* currentUtcInstant
          ms = parseUtcMillis(instant)
        }
      }
      if (ms === undefined || ms < observedMs || instant < evaluation.observedAt) {
        yield* Effect.logWarning('Jev exit advice worker skipped inference due to negative cross-pod clock skew').pipe(
          Effect.annotateLogs({
            cycleId: dispatch.cycleId,
            symbol: dispatch.symbol,
            requestId: evaluation.requestId,
            observedAt: evaluation.observedAt,
            startedAt: instant,
            skewMs: ms === undefined ? null : observedMs - ms,
          }),
        )
        return {
          ok: false as const,
          completion: {
            schemaVersion: 'bayn.exit-advice-completion.v1' as const,
            status: 'Fenced' as const,
            requestId: dispatch.requestId,
            cycleId: dispatch.cycleId,
            authorityGenerationHash: dispatch.authorityGenerationHash,
            symbol: dispatch.symbol,
            reason: 'clock-skew' as const,
            completedAt: instant,
          },
        }
      }
      return { ok: true as const, instant, ms }
    })
    const budgetAt = (nowMs: number) =>
      !Number.isFinite(nowMs) || nowMs >= optionalCutoffMs
        ? 0
        : computeJevExitAdviceInferenceBudgetMs({
            protocolInferenceValidityMs: expiresAtMs - nowMs,
            remainingHoldMs: safetyDeadlineMs - nowMs,
            brokerFreshRemainingMs: holdValidUntilMs - nowMs,
          })
    const preClaimClock = yield* readNonSkewedClock
    if (!preClaimClock.ok) return preClaimClock.completion
    const preClaimNow = preClaimClock.instant
    const preClaimNowMs = preClaimClock.ms
    if (preClaimNowMs >= optionalCutoffMs || budgetAt(preClaimNowMs) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) {
      return {
        schemaVersion: 'bayn.exit-advice-completion.v1' as const,
        status: 'Expired' as const,
        requestId: dispatch.requestId,
        cycleId: dispatch.cycleId,
        authorityGenerationHash: dispatch.authorityGenerationHash,
        symbol: dispatch.symbol,
        completedAt: preClaimNow,
      }
    }
    const claimTimeoutMs = Math.max(
      1,
      Math.min(Duration.toMillis(EXIT_ADVICE_READ_TIMEOUT), optionalCutoffMs - preClaimNowMs),
    )
    const claim = yield* store.claimExecution({
      request: evaluation,
      entryDecisionHash: dispatch.entryDecisionHash,
      checkpointMinuteEndAt: dispatch.checkpointMinuteEndAt,
      ...(options?.fence === undefined ? {} : { fence: options.fence }),
      timeoutMs: claimTimeoutMs,
    })
    if (claim.status === 'MISMATCH') return null
    if (claim.status === 'STALE_EPOCH' || claim.status === 'STALE_AUTHORITY') {
      return {
        schemaVersion: 'bayn.exit-advice-completion.v1' as const,
        status: 'Fenced' as const,
        requestId: dispatch.requestId,
        cycleId: dispatch.cycleId,
        authorityGenerationHash: dispatch.authorityGenerationHash,
        symbol: dispatch.symbol,
        reason: claim.status === 'STALE_EPOCH' ? ('stale-epoch' as const) : ('stale-authority' as const),
        completedAt: yield* currentUtcInstant,
      }
    }
    if (claim.status === 'ALREADY_RECORDED') {
      return {
        schemaVersion: 'bayn.exit-advice-completion.v1' as const,
        status: 'Completed' as const,
        requestId: dispatch.requestId,
        cycleId: dispatch.cycleId,
        authorityGenerationHash: dispatch.authorityGenerationHash,
        symbol: dispatch.symbol,
        action: claim.recordedOutcome.action,
        subreason: claim.recordedOutcome.subreason,
        receiptHash: claim.recordedOutcome.receiptHash,
        expiresAt: dispatch.expiresAt,
        completedAt: claim.recordedOutcome.completedAt,
        outcomeStatus: claim.recordedOutcome.outcomeStatus,
      }
    }
    if (claim.status === 'ALREADY_CLAIMED_UNRECORDED') {
      yield* Effect.logWarning(
        'Jev exit advice claim already exists without a committed receipt; failing closed without duplicate spend',
      ).pipe(
        Effect.annotateLogs({
          cycleId: dispatch.cycleId,
          symbol: dispatch.symbol,
          checkpointMinuteEndAt: dispatch.checkpointMinuteEndAt,
          requestId: dispatch.requestId,
        }),
      )
      return {
        schemaVersion: 'bayn.exit-advice-completion.v1' as const,
        status: 'Ambiguous' as const,
        requestId: dispatch.requestId,
        cycleId: dispatch.cycleId,
        authorityGenerationHash: dispatch.authorityGenerationHash,
        symbol: dispatch.symbol,
        reason: 'claim-unrecorded' as const,
        completedAt: yield* currentUtcInstant,
      }
    }
    if (claim.status === 'SLOT_ALREADY_CLAIMED' || claim.status === 'CONTENDED') {
      yield* Effect.logInfo('Jev exit advice slot already claimed or contended; skipping duplicate spend').pipe(
        Effect.annotateLogs({
          cycleId: dispatch.cycleId,
          symbol: dispatch.symbol,
          checkpointMinuteEndAt: dispatch.checkpointMinuteEndAt,
          requestId: dispatch.requestId,
          claimStatus: claim.status,
        }),
      )
      return {
        schemaVersion: 'bayn.exit-advice-completion.v1' as const,
        status: 'Duplicate' as const,
        requestId: dispatch.requestId,
        cycleId: dispatch.cycleId,
        authorityGenerationHash: dispatch.authorityGenerationHash,
        symbol: dispatch.symbol,
        reason: claim.status === 'CONTENDED' ? ('contended' as const) : ('slot-already-claimed' as const),
        completedAt: yield* currentUtcInstant,
      }
    }
    const startClock = yield* readNonSkewedClock
    if (!startClock.ok) return startClock.completion
    const startedAt = startClock.instant
    const startedMs = startClock.ms
    const budget = budgetAt(startedMs)
    if (budget < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) {
      yield* Effect.logWarning(
        'Jev exit advice expired after claim before dispatch; skipping provider call without fabricating HOLD',
      ).pipe(
        Effect.annotateLogs({
          cycleId: dispatch.cycleId,
          symbol: dispatch.symbol,
          checkpointMinuteEndAt: dispatch.checkpointMinuteEndAt,
          requestId: dispatch.requestId,
        }),
      )
      return {
        schemaVersion: 'bayn.exit-advice-completion.v1' as const,
        status: 'Expired' as const,
        requestId: dispatch.requestId,
        cycleId: dispatch.cycleId,
        authorityGenerationHash: dispatch.authorityGenerationHash,
        symbol: dispatch.symbol,
        completedAt: startedAt,
      }
    }
    const response = yield* client.evaluate(evaluation.request, budget).pipe(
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
    const rejectedResponse = Result.isFailure(response) ? rejectedUsage(response.failure, dispatch.requestHash) : null
    const responseHash =
      rejectedResponse === null
        ? null
        : yield* Effect.fromResult(canonicalHashV1Result(rejectedResponse)).pipe(
            Effect.mapError((cause) =>
              operationalError({
                component: 'strategy',
                operation: 'jev-exit-advice',
                message: 'Rejected exit advice response could not be canonically hashed',
                cause,
              }),
            ),
          )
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
    ).pipe(
      Effect.mapError((cause) =>
        operationalError({
          component: 'strategy',
          operation: 'jev-exit-advice',
          message: 'Exit advice evaluation receipt failed validation',
          cause,
        }),
      ),
    )
    const resolution = yield* Effect.fromResult(makeJevExitAdviceResolution(evaluation, receipt)).pipe(
      Effect.mapError((cause) =>
        operationalError({
          component: 'strategy',
          operation: 'jev-exit-advice',
          message: 'Exit advice evaluation resolution failed validation',
          cause,
        }),
      ),
    )
    const decision = Result.isSuccess(response)
      ? evaluateJevExitAdviceResponse({
          facts: dispatch.facts,
          request: evaluation.request,
          rawResponse: response.success.response,
        })
      : undefined
    const action = decision?.action ?? 'HOLD'
    const subreason = decision?.subreason ?? null
    const recordedResult = yield* store
      .recordOutcome({
        request: evaluation,
        receipt,
        resolution,
        entryDecisionHash: dispatch.entryDecisionHash,
        checkpointMinuteEndAt: dispatch.checkpointMinuteEndAt,
        factsHash: dispatch.factsHash,
        policyHash: dispatch.policyHash,
        action,
        subreason,
        ...(action === 'EXIT' ? { contextSnapshotId: dispatch.contextSnapshotId, facts: dispatch.facts } : {}),
      })
      .pipe(Effect.result)
    if (Result.isFailure(recordedResult)) {
      const reconciled = yield* store
        .claimExecution({
          request: evaluation,
          entryDecisionHash: dispatch.entryDecisionHash,
          checkpointMinuteEndAt: dispatch.checkpointMinuteEndAt,
          ...(options?.fence === undefined ? {} : { fence: options.fence }),
          timeoutMs: Duration.toMillis(EXIT_ADVICE_READ_TIMEOUT),
        })
        .pipe(Effect.result)
      if (Result.isSuccess(reconciled) && reconciled.success.status === 'ALREADY_RECORDED') {
        const persisted = reconciled.success.recordedOutcome
        yield* Effect.logInfo('Jev position consultation reconciled committed concurrent outcome').pipe(
          Effect.annotateLogs({
            cycleId: dispatch.cycleId,
            symbol: dispatch.symbol,
            checkpointMinuteEndAt: dispatch.checkpointMinuteEndAt,
            requestId: evaluation.requestId,
            receiptHash: persisted.receiptHash,
            action: persisted.action,
            subreason: persisted.subreason,
            outcomeStatus: persisted.outcomeStatus,
            executionMode: 'async-worker',
          }),
        )
        return {
          schemaVersion: 'bayn.exit-advice-completion.v1' as const,
          status: 'Completed' as const,
          requestId: dispatch.requestId,
          cycleId: dispatch.cycleId,
          authorityGenerationHash: dispatch.authorityGenerationHash,
          symbol: dispatch.symbol,
          action: persisted.action,
          subreason: persisted.subreason,
          receiptHash: persisted.receiptHash,
          expiresAt: dispatch.expiresAt,
          completedAt: persisted.completedAt,
          outcomeStatus: persisted.outcomeStatus,
        }
      }
      return yield* recordedResult.failure
    }
    const derivedOutcome = yield* Effect.fromResult(
      deriveJevExitConsultationOutcome({
        request: evaluation,
        checkpointMinuteEndAt: dispatch.checkpointMinuteEndAt,
        receipt,
        evaluation: { requestId: evaluation.requestId, action, subreason },
        actionTaken: false,
      }),
    ).pipe(
      Effect.mapError((cause) =>
        operationalError({
          component: 'strategy',
          operation: 'jev-exit-advice',
          message: 'Exit advice consultation outcome derivation failed',
          cause,
        }),
      ),
    )
    yield* recordJevExitConsultationOutcomeMetric(derivedOutcome.outcome, derivedOutcome.httpStatus)
    yield* Effect.logInfo('Jev position consultation recorded').pipe(
      Effect.annotateLogs({
        cycleId: dispatch.cycleId,
        symbol: dispatch.symbol,
        checkpointMinuteEndAt: dispatch.checkpointMinuteEndAt,
        requestId: evaluation.requestId,
        receiptHash: receipt.receiptHash,
        consultationOutcome: derivedOutcome.outcome,
        httpStatus: derivedOutcome.httpStatus,
        usageStatus: derivedOutcome.usageStatus,
        safeAction: action,
        action,
        subreason,
        outcome: Result.isFailure(response) ? response.failure.failure : 'RECEIVED',
        executionMode: 'async-worker',
      }),
    )
    return {
      schemaVersion: 'bayn.exit-advice-completion.v1' as const,
      status: 'Completed' as const,
      requestId: dispatch.requestId,
      cycleId: dispatch.cycleId,
      authorityGenerationHash: dispatch.authorityGenerationHash,
      symbol: dispatch.symbol,
      action,
      subreason,
      receiptHash: receipt.receiptHash,
      expiresAt: dispatch.expiresAt,
      completedAt: receipt.completedAt,
      outcomeStatus: Result.isSuccess(response) ? ('RECEIVED' as const) : ('FAILED' as const),
    }
  })
