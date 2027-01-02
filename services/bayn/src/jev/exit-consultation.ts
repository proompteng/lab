import { Duration, Effect, Exit, Latch, Option, Redacted, Result, Schema } from 'effect'
import { compareCodePoint } from '../compare'
import type { AutonomousCycle } from '../cycle/model'
import type { OperationalError } from '../errors'
import { canonicalHashV1Result } from '../hash'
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
import { JevFailure, JevResponseSchema } from './contract'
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
  computeExitSpreadBps,
  computeJevExitAdviceInferenceBudgetMs,
  computeJevExitAdviceOptionalCutoffMs,
  computeJevExitAdviceSnapshotId,
  isJevExitAdviceCooldownElapsed,
  JEV_EXIT_ADVICE_BROKER_SAFETY_RESERVE_MS,
  JEV_EXIT_ADVICE_HOLD_SAFETY_RESERVE_MS,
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
  resolveJevExitAdviceCheckpointSlot,
  type JevExitAdviceDecision,
  type JevExitAdviceEvaluationReceipt,
  type JevExitAdviceEvaluationRequest,
  type JevExitAdviceFacts,
  type JevExitAdviceRecordedExit,
  type JevExitAdviceWindowBarSummary,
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
import { incumbentXenonServingPolicy, resolveExitControlsForExitPlanSource, type ExitAdviceJevRule } from './setups/incumbent'
import { lookupSetupById } from './setups/registry'
import type { AnySetupDefinition, CompiledServingPolicy, ManagementRule } from './setups/types'

const MAX_OBSERVED_WINDOWS = 128
const EXIT_ADVICE_READ_TIMEOUT = Duration.millis(750)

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
  const { request, receipt, facts } = pendingExit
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
    request.request.model !== 'jev-1.16.0' ||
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
    computeExitSpreadBps(input.quote.bidPrice, input.quote.askPrice) > JEV_EXIT_ADVICE_MAX_SPREAD_BPS ||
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
    const entrySource = entryPlan.levels.source
    if ('setup' in entrySource && entrySource.setup === 'INSTALLED_SETUP') {
      const activePolicy = input.servingPolicy ?? incumbentXenonServingPolicy
      const setupResult = lookupSetupById(activePolicy, entrySource.setupId)
      if (
        Result.isFailure(setupResult) ||
        setupResult.success.workflow === undefined ||
        setupResult.success.ref.versionHash !== entrySource.setupVersionHash ||
        activePolicy.policyVersionHash !== entrySource.policyVersionHash ||
        setupResult.success.tags?.includes(entrySource.tag) !== true
      ) {
        return
      }
      const setupWorkflow = setupResult.success.workflow
      const observedMs = parseUtcMillis(observedAt)
      const fillMs = parseUtcMillis(fill.occurredAt)
      const holdValidUntilMs = parseUtcMillis(hold.validUntil)
      if (observedMs === undefined || fillMs === undefined || holdValidUntilMs === undefined) return
      const checkpointMinuteEndMs = jevSignalWindowEndMs(observedMs, {
        decisionDelaySeconds: protocol.decisionDelaySeconds,
      })
      if (checkpointMinuteEndMs <= fillMs || checkpointMinuteEndMs - 60_000 < fillMs) return
      const checkpointMinuteEndAt = utcInstantFromEpochMillis(checkpointMinuteEndMs)
      const store = yield* Effect.serviceOption(JevExitAdviceStore)
      const client = yield* Effect.serviceOption(JevClient)
      if (Option.isNone(store) || Option.isNone(client)) return
      const position = { cycleId, entryDecisionHash, symbol, checkpointMinuteEndAt }
      const phaseCloseMs = xenonPhaseCloseAtMs(protocol, entryPlan, calendar, sessionDate)
      const mandatoryAtMs = Math.min(input.beforeMs, Date.parse(exitAt), phaseCloseMs ?? Number.POSITIVE_INFINITY)
      if (!Number.isFinite(mandatoryAtMs) || mandatoryAtMs - observedMs < JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS) {
        return
      }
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
      const { quote } = yield* Effect.fromResult(
        verifiedPositionQuote({ ...hold.evidence, symbol, ...(short ? { positionSide: 'SHORT' as const } : {}) }, source),
      )
      if (computeExitSpreadBps(quote.bidPrice, quote.askPrice) > JEV_EXIT_ADVICE_MAX_SPREAD_BPS) return
      if (remaining(Date.parse(yield* currentUtcInstant)) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) return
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
      if (Option.isNone(history)) return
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
      const checkpoint = setupWorkflow.evaluateManagementCheckpoint({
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
        ...(entrySource.meta === undefined ? {} : { positionSourceMeta: entrySource.meta }),
      })
      if (checkpoint.kind !== 'CHECKPOINT') return
      if (remaining(Date.parse(yield* currentUtcInstant)) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) return
      const { request, requestHash } = yield* Effect.fromResult(setupWorkflow.presentManagementExit(checkpoint.facts))
      const contextSnapshotId = contextSnapshot.manifest.snapshotId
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
          validateRequest: () => Result.void,
        }),
      )
      return {
        mode: 'SETUP_CONSULT' as const,
        input,
        store: store.value,
        client: client.value,
        portfolio,
        position,
        positionSide: short ? ('SHORT' as const) : ('LONG' as const),
        safetyDeadlineMs,
        optionalCutoffMs,
        remaining,
        contextSnapshotId,
        setupSource: entrySource,
        setupWorkflow,
        setupFacts: checkpoint.facts,
        factsHash: checkpoint.factsHash,
        evaluation,
        urgencyFacts: {
          symbol,
          actionableZone: 'FAILED_TRADE' as const,
          netUnrealizedBps: 0,
          barConfirmedGivebackBps: null,
          sustainedPeakFavorableExcursionBps: null,
          peakFavorableExcursionBps: null,
        },
      }
    }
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
    if (Option.isNone(store)) return
    const position = { cycleId, entryDecisionHash, symbol, checkpointMinuteEndAt }
    const phaseCloseMs = xenonPhaseCloseAtMs(protocol, entryPlan, calendar, sessionDate)
    const mandatoryAtMs = Math.min(input.beforeMs, Date.parse(exitAt), phaseCloseMs ?? Number.POSITIVE_INFINITY)
    // Allow [110s, 120s) only to recover a previously accepted EXIT within its 10s validity window;
    // new consultations strictly require >= 120s remaining below.
    if (
      !Number.isFinite(mandatoryAtMs) ||
      mandatoryAtMs - observedMs < JEV_EXIT_ADVICE_MIN_REMAINING_HOLD_MS - protocol.inferenceValidityMs
    )
      return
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
    const { management: managementRule, exit: exitRule } = resolveExitControlsForExitPlanSource(entryPlan.levels.source)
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
            managementRule.ruleId,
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
          const recheckedZone = managementRule.recheckCachedZone(cached.summary, mark.quoteState)
          if (!managementRule.isActionableZone(recheckedZone)) return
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
        managementRule,
        exitRule,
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
          facts: history.value.pendingExit.facts,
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
          contextSnapshotId: recovery.contextSnapshotId,
          facts: recovery.facts,
          factsHash: recovery.factsHash,
          evaluation: recovery.request,
          receipt: recovery.receipt,
          inference: recovery.inference,
          decision: recovery.decision,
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
    )
      return
    const facts = mark.withMarketContext(contextSnapshot)
    if (facts.postFillBarCount < JEV_EXIT_ADVICE_MIN_POST_FILL_BARS) return
    const inspection = inspectSymbolWindowBars({
      bars: contextSnapshot.bars,
      symbol,
      positionSide: mark.quoteState.positionSide,
      fillBasisPriceMicros: mark.quoteState.fillBasisPriceMicros,
      estimatedRoundTripFeeBps: facts.estimatedRoundTripFeeBps,
      firstFillMs: fillMs,
      observedAt,
      checkpointMinuteEndMs,
    })
    if (!inspection.hasLatestMinuteBar || inspection.hasFutureIngestedSymbolBar) return
    if (!managementRule.isActionableZone(facts.actionableZone)) {
      if (windowKey !== null) {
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
    if (windowKey !== null) observedWindows.delete(windowKey)
    if (remaining(Date.parse(yield* currentUtcInstant)) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) return

    const { request, requestHash } = yield* Effect.fromResult(exitRule.present(facts))
    const factsHash = yield* Effect.fromResult(canonicalHashV1Result(facts))
    const contextSnapshotId = contextSnapshot.manifest.snapshotId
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
      exitRule,
      facts,
      factsHash,
      evaluation,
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
  SETUP_CONSULT: 2,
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
              prepared.mode === 'CONSULT' || prepared.mode === 'SETUP_CONSULT'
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
            compareJevExitUrgency(
              a.prepared.mode === 'SETUP_CONSULT' ? a.prepared.urgencyFacts : a.prepared.facts,
              b.prepared.mode === 'SETUP_CONSULT' ? b.prepared.urgencyFacts : b.prepared.facts,
            ) || preparedModePriority[a.prepared.mode] - preparedModePriority[b.prepared.mode],
        )
        .shift()
    })
    return { next }
  })

export const executeJevPositionExitConsultation = (prepared: PreparedExit) =>
  Effect.gen(function* () {
    if (prepared.mode === 'AWAIT_CANCEL_PUBLICATION') return
    if (prepared.mode === 'SETUP_CONSULT') {
      const {
        input: { hold, cycle, calendar, marketData, servingPolicy },
        portfolio,
        position,
        positionSide,
        optionalCutoffMs,
        contextSnapshotId,
        setupSource,
        setupWorkflow,
        setupFacts,
        factsHash,
        evaluation,
        store,
        client,
        remaining,
      } = prepared
      const { protocol, sessionDate } = hold.evidence
      const { cycleId, symbol, entryDecisionHash, checkpointMinuteEndAt } = position
      const { authorityGenerationHash, observedAt, expiresAt, request, requestHash } = evaluation
      const preClaimNowMs = Date.parse(yield* currentUtcInstant)
      if (preClaimNowMs >= optionalCutoffMs || remaining(preClaimNowMs) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) {
        yield* recordJevExitConsultationOutcomeMetric('EXPIRED', null)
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
      const decision = Result.isSuccess(response)
        ? setupWorkflow.interpretManagementExit(
            {
              request,
              requestHash: response.success.requestHash,
              responseHash: response.success.responseHash,
              response: response.success.response,
            },
            setupFacts,
          )
        : undefined
      const action = decision?.action ?? 'HOLD'
      const subreason = action === 'EXIT' ? ('FAILED_THESIS' as const) : null
      yield* store.recordOutcome({
        request: evaluation,
        receipt,
        resolution,
        entryDecisionHash,
        checkpointMinuteEndAt,
        factsHash,
        policyHash: setupWorkflow.managementPolicyHash,
        action,
        subreason,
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
      if (Result.isFailure(response) || decision?.action !== 'EXIT') return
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
              advice: {
                schemaVersion: 'bayn.jev-setup-exit-advice.v1',
                ...position,
                authorityGenerationHash,
                positionSide,
                setupId: setupSource.setupId,
                setupVersionHash: setupSource.setupVersionHash,
                policyVersionHash: setupSource.policyVersionHash,
                factsObservedAt: observedAt,
                contextSnapshotId,
                facts: setupFacts,
                factsHash,
                request,
                requestHash,
                requestId: evaluation.requestId,
                inference: response.success,
                receiptHash: receipt.receiptHash,
                policyHash: setupWorkflow.managementPolicyHash,
                decision: {
                  action: 'EXIT',
                  subreason: 'FAILED_THESIS',
                  reason: decision.reason,
                  requestHash: decision.requestHash,
                  responseHash: decision.responseHash,
                },
              },
            },
          },
          servingPolicy === undefined ? undefined : { servingPolicy },
        ),
      )
      const now = yield* currentUtcInstant
      if (now >= hold.validUntil || now >= target.commitDeadlineAt || Date.parse(now) >= optionalCutoffMs) return
      yield* recordJevExitConsultationActionTakenMetric('FAILED_THESIS')
      return target
    }
    const {
      input: { hold, cycle, calendar, marketData },
      portfolio,
      position,
      optionalCutoffMs,
      contextSnapshotId,
      facts,
      evaluation,
    } = prepared
    const { protocol, sessionDate } = hold.evidence
    const { cycleId, symbol, entryDecisionHash, checkpointMinuteEndAt } = position
    const { authorityGenerationHash, observedAt, expiresAt, request, requestHash } = evaluation
    let acceptedInference:
      | Extract<JevExitAdviceEvaluationReceipt['outcome'], { status: 'RECEIVED' }>['inference']
      | undefined
    let acceptedReceiptHash: string | undefined
    let acceptedDecision: JevExitAdviceDecision | undefined
    if (prepared.mode === 'RECOVER') {
      acceptedInference = prepared.inference
      acceptedReceiptHash = prepared.receipt.receiptHash
      acceptedDecision = prepared.decision
    } else {
      const { store, client, remaining, exitRule, factsHash } = prepared
      const preClaimNowMs = Date.parse(yield* currentUtcInstant)
      if (preClaimNowMs >= optionalCutoffMs || remaining(preClaimNowMs) < JEV_EXIT_ADVICE_MIN_INFERENCE_BUDGET_MS) {
        yield* recordJevExitConsultationOutcomeMetric('EXPIRED', null)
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
      const decision = Result.isSuccess(response)
        ? exitRule.interpret(
            {
              request,
              requestHash: response.success.requestHash,
              responseHash: response.success.responseHash,
              response: response.success.response,
            },
            facts,
          )
        : undefined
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
        policyHash: jevExitAdvicePolicyHash,
        action,
        subreason,
        ...(action === 'EXIT' ? { contextSnapshotId, facts } : {}),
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
      acceptedInference = response.success
      acceptedReceiptHash = receipt.receiptHash
      acceptedDecision = decision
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
            inference: acceptedInference,
            receiptHash: acceptedReceiptHash,
            policyHash: jevExitAdvicePolicyHash,
            decision: acceptedDecision,
          },
        },
      }),
    )
    const now = yield* currentUtcInstant
    if (now >= hold.validUntil || now >= target.commitDeadlineAt || Date.parse(now) >= optionalCutoffMs) return
    if (acceptedDecision.subreason !== null) {
      yield* recordJevExitConsultationActionTakenMetric(acceptedDecision.subreason)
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
