import { Result } from 'effect'

import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { equityClockSession } from '../equity-hours'
import { equityShortIsEligible, type EquityShortEligibility } from '../execution/equity-short'
import { defaultBaynFeatureFlags } from '../feature-flags/catalog'
import { intradayAgeNanos, intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket, regularEquitySessionCloseAt, regularEquitySessions } from '../market-hours'
import { defaultXenonFrozenRankingInputs, defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import type { XenonOrderSide } from '../strategy/xenon-intraday-core/signals'
import { utcInstantFromEpochMillis } from '../time'
import { JevCandidatePlanStatus, type JevBatchPlan } from './batch'
import { jevSignalDueAtMs, jevSignalIntervalMs } from './observation-query'
import { JevPurpose, type JevPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import type { JevProtocol } from './protocol'
import { hasPostStopCooldownProtocol } from './protocol-features'
import {
  defaultSessionReentryPolicy,
  evaluateResolvedSessionReentryGate,
  isXenonSessionReentryGateProtocol,
  resolveCausalSessionClosedRoundTrips,
} from './session-reentry-policy'
import { isSideInPostStopCooldown, postStopCooldownWindowForProtocol } from './session-stop-cooldown'
import { hasOpeningHistoryForSymbol, type JevTradingSignalOptions } from './trading-signals'
import type { XenonHistory } from './xenon-history'
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'
import { evaluateXenonPlanWithFullBasket, xenonDecisionWindow } from './xenon-signals'

export type XenonOpeningPrecommitDecision =
  | { readonly _tag: 'Proceed' }
  | {
      readonly _tag: 'Wait'
      readonly readiness:
        | DecisionReadinessReason.NoEligibleCandidate
        | DecisionReadinessReason.SnapshotStale
        | DecisionReadinessReason.SnapshotUnavailable
      readonly message: string
      readonly availableAt?: string
    }

const proceed: XenonOpeningPrecommitDecision = { _tag: 'Proceed' }

interface OpeningPrecommitObservation {
  readonly protocol: JevProtocol
  readonly snapshot: StrategyMarketSnapshot
  readonly portfolio: JevPortfolio
  readonly xenonHistory?: XenonHistory | undefined
  readonly xenonFilledSymbols?: readonly string[] | undefined
  readonly equityShortEligibility?: Readonly<Record<string, EquityShortEligibility>> | undefined
}

interface LiveOpeningLeg {
  readonly symbol: string
  readonly tag: string
  readonly side: XenonOrderSide
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null

const liveOpeningLegsFromPlan = (plan: JevBatchPlan): LiveOpeningLeg[] => {
  const legs: LiveOpeningLeg[] = []
  for (const candidate of plan.candidates) {
    if (candidate.status !== JevCandidatePlanStatus.Requested) continue
    const xenonCandidate = candidate.request.request.numericalState['xenonCandidate']
    if (!isRecord(xenonCandidate)) continue
    const { tag, side } = xenonCandidate
    if (typeof tag !== 'string' || (side !== 'LONG' && side !== 'SHORT')) continue
    legs.push({ symbol: candidate.symbol, tag, side })
  }
  return legs
}

const indexOpeningBars = (
  snapshot: StrategyMarketSnapshot,
  openMs: number,
  observedAtNanos: bigint,
  signalMinute: number,
): ReadonlyMap<string, ReadonlySet<number>> => {
  const validMinutesBySymbol = new Map<string, Set<number>>()
  for (const bar of snapshot.bars) {
    if (!bar.final) continue
    if (bar.marketSession !== undefined && bar.marketSession !== 'regular') continue
    if (bar.ingestedAt !== undefined && intradayInstantNanos(bar.ingestedAt) > observedAtNanos) continue
    if (!Number.isFinite(bar.open) || bar.open <= 0 || !Number.isFinite(bar.close) || bar.close <= 0) {
      continue
    }
    const minuteIndex = (Date.parse(bar.eventAt) - openMs) / 60_000
    if (minuteIndex !== 0 && minuteIndex !== 1 && minuteIndex !== signalMinute) continue
    let set = validMinutesBySymbol.get(bar.symbol)
    if (set === undefined) {
      set = new Set<number>()
      validMinutesBySymbol.set(bar.symbol, set)
    }
    set.add(minuteIndex)
  }
  return validMinutesBySymbol
}

const classifyMissingSymbolsReadiness = (
  snapshot: StrategyMarketSnapshot,
  missingSymbols: readonly string[],
):
  | DecisionReadinessReason.NoEligibleCandidate
  | DecisionReadinessReason.SnapshotStale
  | DecisionReadinessReason.SnapshotUnavailable => {
  if (missingSymbols.length === 0) return DecisionReadinessReason.NoEligibleCandidate
  const { manifest } = snapshot
  const exclusions = new Map((manifest.candidateExclusions ?? []).map((entry) => [entry.symbol, entry.reason]))
  const maxAgeNanos = millisecondsAsNanos(manifest.maximumQuoteAgeMs)
  const observedAtNanos = intradayInstantNanos(manifest.observedAt)
  const isStaleOrFuture = (symbol: string): boolean => {
    if (exclusions.get(symbol) === 'freshness') return true
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined) return false
    const age = intradayAgeNanos(manifest.observedAt, quote.eventAt)
    if (age < 0n || age > maxAgeNanos) return true
    if (quote.ingestedAt !== undefined && intradayInstantNanos(quote.ingestedAt) > observedAtNanos) return true
    return false
  }
  if (missingSymbols.every(isStaleOrFuture)) return DecisionReadinessReason.SnapshotStale
  const isUnavailable = (symbol: string): boolean =>
    exclusions.get(symbol) === 'not-ready' || snapshot.latestQuotes[symbol] === undefined
  if (missingSymbols.every(isUnavailable)) return DecisionReadinessReason.SnapshotUnavailable
  return DecisionReadinessReason.NoEligibleCandidate
}

const classifyOpeningWait = (input: {
  readonly observation: OpeningPrecommitObservation
  readonly liveLegs: readonly LiveOpeningLeg[]
  readonly signalOptions?: JevTradingSignalOptions | undefined
}): XenonOpeningPrecommitDecision => {
  const { observation, signalOptions } = input
  const { protocol, snapshot, portfolio, xenonHistory, xenonFilledSymbols = [], equityShortEligibility } = observation
  const { manifest } = snapshot
  if (
    !isV60PaperXenonProtocol(protocol) ||
    portfolio.purpose !== JevPurpose.Entry ||
    isContinuousMarket(manifest.calendar)
  ) {
    return proceed
  }
  const window = xenonDecisionWindow(manifest, protocol, 2)
  if (Result.isFailure(window) || window.success.originatingMinute !== 1) return proceed
  const { open, minute: signalMinute, originatingMinute } = window.success
  const heldPositions = portfolio.brokerState.positions.filter((position) => BigInt(position.quantityAtoms) !== 0n)
  const heldSymbols =
    portfolio.concurrentDisjointPositions === true
      ? new Set(heldPositions.map((position) => position.symbol))
      : undefined
  if (heldSymbols !== undefined && heldSymbols.size >= protocol.maximumPositions) return proceed

  const filledSet = new Set(xenonFilledSymbols)
  if (heldPositions.length !== filledSet.size || heldPositions.some((p) => !filledSet.has(p.symbol))) {
    return proceed
  }
  const lastTick = signalMinute === originatingMinute + 2
  if (filledSet.size === 0 && lastTick) return proceed

  // Evaluate immutable bar-level opening regime with a flat portfolio so live quote filtering
  // or observed-ranking partial fills (e.g. META/AMD) never mask whether F1/F3_W1A fired on bars 0 & 1.
  const barLevelFlags = {
    ...(signalOptions?.featureFlags ?? defaultBaynFeatureFlags),
    xenonObservedRanking: false,
  }
  const barLevelPlan = evaluateXenonPlanWithFullBasket(
    {
      protocol,
      snapshot,
      portfolio: {
        ...portfolio,
        brokerState: {
          ...portfolio.brokerState,
          positions: [],
        },
      },
      ...(xenonHistory === undefined ? {} : { xenonHistory }),
      xenonFilledSymbols: [],
    },
    {
      graceMinutes: 2,
      featureFlags: barLevelFlags,
      ...(signalOptions?.sessionClosedRoundTrips === undefined
        ? {}
        : { sessionClosedRoundTrips: signalOptions.sessionClosedRoundTrips }),
      ...(signalOptions?.sessionClosedRoundTripsError === undefined
        ? {}
        : { sessionClosedRoundTripsError: signalOptions.sessionClosedRoundTripsError }),
      ...(signalOptions?.sessionFills === undefined ? {} : { sessionFills: signalOptions.sessionFills }),
    },
  )
  if (Result.isFailure(barLevelPlan)) return proceed
  const fullEnters = barLevelPlan.success.fullOriginatingOrders.filter((order) => order.action === 'ENTER')
  if (fullEnters.length === 0) return proceed

  const isF1 = fullEnters.some((order) => order.tag.startsWith('F1_'))
  const isF3W1a = !isF1 && fullEnters.some((order) => order.tag.startsWith('F3_W1A_'))
  if (!isF1 && !isF3W1a) return proceed

  const liveLegs = input.liveLegs.filter((leg) => !filledSet.has(leg.symbol) && heldSymbols?.has(leg.symbol) !== true)
  const observedRanking = signalOptions?.featureFlags?.xenonObservedRanking === true

  let hedgeSide: XenonOrderSide | undefined
  let dirSide: XenonOrderSide | undefined
  let needHedge = false
  let needDir = false
  let needLong = false
  let needShort = false

  if (isF1) {
    const barHedge = fullEnters.find((order) => order.tag === 'F1_MEGA_HEDGE')
    const barDir = fullEnters.find((order) => order.tag !== 'F1_MEGA_HEDGE')
    hedgeSide = barHedge?.side ?? (barDir === undefined ? undefined : barDir.side === 'SHORT' ? 'LONG' : 'SHORT')
    if (hedgeSide === undefined) return proceed
    dirSide = hedgeSide === 'SHORT' ? 'LONG' : 'SHORT'
    const pinnedMega = xenonFilledSymbols.find((symbol) => portfolioRiskClusterForSymbol(symbol) === 'MEGACAP_TECH')
    const hedgeHeld = pinnedMega !== undefined
    const dirHeld = xenonFilledSymbols.some((symbol) => portfolioRiskClusterForSymbol(symbol) !== 'MEGACAP_TECH')
    const liveHedges = liveLegs.filter((leg) => leg.tag === 'F1_MEGA_HEDGE')
    const liveDirs = liveLegs.filter(
      (leg) => leg.tag.startsWith('F1_') && leg.tag !== 'F1_MEGA_HEDGE' && leg.side === dirSide,
    )
    const pairable =
      liveHedges.length + liveDirs.length > 0 &&
      (hedgeHeld || liveHedges.length > 0) &&
      (dirHeld || liveDirs.length > 0) &&
      (!dirHeld || hedgeHeld || liveHedges.length > 0) &&
      (!hedgeHeld || dirHeld || liveDirs.length > 0)
    if (pairable) return proceed
    needHedge = !hedgeHeld && (liveHedges.length === 0 || (dirHeld && !hedgeHeld))
    needDir = !dirHeld && (liveDirs.length === 0 || (hedgeHeld && !dirHeld))
  } else {
    let filledLongs = 0
    let filledShorts = 0
    for (const pos of heldPositions) {
      if (!filledSet.has(pos.symbol)) continue
      if (BigInt(pos.quantityAtoms) > 0n) filledLongs += 1
      else filledShorts += 1
    }
    const liveLongs = liveLegs.filter((leg) => leg.tag.startsWith('F3_W1A_') && leg.side === 'LONG')
    const liveShorts = liveLegs.filter((leg) => leg.tag.startsWith('F3_W1A_') && leg.side === 'SHORT')
    const pairable =
      liveLongs.length + liveShorts.length > 0 &&
      filledLongs + liveLongs.length >= 1 &&
      filledShorts + liveShorts.length >= 1 &&
      (filledLongs <= filledShorts || liveShorts.length >= 1) &&
      (filledShorts <= filledLongs || liveLongs.length >= 1)
    if (pairable) return proceed
    needLong = filledLongs + liveLongs.length === 0 || (filledShorts > filledLongs && liveLongs.length === 0)
    needShort = filledShorts + liveShorts.length === 0 || (filledLongs > filledShorts && liveShorts.length === 0)
  }

  const accountId = portfolio.brokerState.account.accountId
  const resolvedRoundTrips = isXenonSessionReentryGateProtocol(protocol)
    ? resolveCausalSessionClosedRoundTrips({
        sessionDate: manifest.sessionDate,
        accountId,
        cutoffAt: manifest.observedAt,
        cutoffMinute: signalMinute,
        feeModel: protocol.executionModel,
        ...(signalOptions?.sessionFills === undefined ? {} : { sessionFills: signalOptions.sessionFills }),
        ...(signalOptions?.sessionClosedRoundTrips === undefined
          ? {}
          : { sessionClosedRoundTrips: signalOptions.sessionClosedRoundTrips }),
        ...(signalOptions?.sessionClosedRoundTripsError === undefined
          ? {}
          : { sessionClosedRoundTripsError: signalOptions.sessionClosedRoundTripsError }),
      })
    : undefined
  if (resolvedRoundTrips !== undefined && Result.isFailure(resolvedRoundTrips)) return proceed

  const regularSession = regularEquitySessions(manifest.calendar).find((entry) => entry.date === manifest.sessionDate)
  if (regularSession === undefined) return proceed
  const regularCloseAt = regularEquitySessionCloseAt(manifest.calendar, manifest.sessionDate)
  const isRegularSession = equityClockSession(manifest.observedAt, regularCloseAt) === 'regular'
  const cooldownWindow = hasPostStopCooldownProtocol(protocol)
    ? postStopCooldownWindowForProtocol(protocol, manifest.observedAt)
    : undefined
  const validMinutesBySymbol = indexOpeningBars(snapshot, open, intradayInstantNanos(manifest.observedAt), signalMinute)
  const accountShortBlocked =
    equityShortEligibility !== undefined &&
    Object.values(equityShortEligibility).some(
      (entry) => !entry.accountActive || entry.shortingEnabled !== true || entry.noShorting !== false,
    )
  const candidates = manifest.candidateSymbols ?? protocol.candidateSymbols
  const frozenInputs: Readonly<Record<string, readonly [number, number]>> = defaultXenonFrozenRankingInputs

  const isStructurallyEligible = (symbol: string, side: XenonOrderSide): boolean => {
    if (heldSymbols?.has(symbol) === true || filledSet.has(symbol)) return false
    const mins = validMinutesBySymbol.get(symbol)
    if (mins === undefined || !mins.has(0) || !mins.has(1) || !mins.has(signalMinute)) return false
    if (!hasOpeningHistoryForSymbol(observation, symbol, 1, signalMinute)) return false
    if (
      cooldownWindow !== undefined &&
      isSideInPostStopCooldown(portfolio.sessionStoppedSides, symbol, side, cooldownWindow)
    ) {
      return false
    }
    if (
      resolvedRoundTrips !== undefined &&
      resolvedRoundTrips.success.length > 0 &&
      !evaluateResolvedSessionReentryGate({
        closedRoundTrips: resolvedRoundTrips.success,
        symbol,
        side,
        evaluatedAt: manifest.observedAt,
        evaluatedMinute: signalMinute,
        policy: defaultSessionReentryPolicy,
      }).admitted
    ) {
      return false
    }
    if (side === 'SHORT') {
      if (!isRegularSession || accountShortBlocked) return false
      if (
        equityShortEligibility !== undefined &&
        Object.hasOwn(equityShortEligibility, symbol) &&
        !equityShortIsEligible(equityShortEligibility[symbol], accountId, symbol, manifest.observedAt)
      ) {
        return false
      }
    }
    return true
  }

  let structurallyFeasible = false
  let readiness:
    | DecisionReadinessReason.NoEligibleCandidate
    | DecisionReadinessReason.SnapshotStale
    | DecisionReadinessReason.SnapshotUnavailable = DecisionReadinessReason.NoEligibleCandidate
  let message = ''

  if (isF1 && hedgeSide !== undefined && dirSide !== undefined) {
    const structHedges: string[] = []
    const structDirs: string[] = []
    for (const symbol of candidates) {
      const cluster = portfolioRiskClusterForSymbol(symbol)
      const frozen = frozenInputs[symbol]
      if (
        cluster === 'MEGACAP_TECH' &&
        (observedRanking ||
          (frozen !== undefined &&
            frozen[0] <= defaultXenonIntradayCorePolicy.maxMegaHalfSpreadBps &&
            frozen[1] >= defaultXenonIntradayCorePolicy.minTobUsd)) &&
        isStructurallyEligible(symbol, hedgeSide)
      ) {
        structHedges.push(symbol)
      }
      if (
        ((cluster === 'SEMICONDUCTORS' &&
          (observedRanking ||
            (frozen !== undefined &&
              frozen[0] <= defaultXenonIntradayCorePolicy.maxSemiHalfSpreadBps &&
              frozen[1] >= defaultXenonIntradayCorePolicy.minTobUsd))) ||
          cluster === 'BROAD_INDEX') &&
        isStructurallyEligible(symbol, dirSide)
      ) {
        structDirs.push(symbol)
      }
    }
    structurallyFeasible =
      (!needHedge || structHedges.length > 0) &&
      (!needDir || structDirs.length > 0) &&
      (structHedges.length > 0 || structDirs.length > 0)
    const hedgeReadiness = needHedge
      ? classifyMissingSymbolsReadiness(snapshot, structHedges)
      : DecisionReadinessReason.NoEligibleCandidate
    const dirReadiness = needDir
      ? classifyMissingSymbolsReadiness(snapshot, structDirs)
      : DecisionReadinessReason.NoEligibleCandidate
    // signals.ts returns [] before evaluating directional legs whenever no F1 megacap hedge qualifies,
    // so classify a stale/unavailable hedge side directly rather than diluting it with unrelated fresh dirs.
    readiness = hedgeReadiness !== DecisionReadinessReason.NoEligibleCandidate ? hedgeReadiness : dirReadiness
    message = needHedge
      ? 'Opening F1 window is waiting for an eligible megacap hedge quote'
      : 'Opening F1 window is waiting for an eligible paired directional quote'
  } else {
    const structLongs: string[] = []
    const structShorts: string[] = []
    for (const symbol of candidates) {
      const cluster = portfolioRiskClusterForSymbol(symbol)
      if (cluster === undefined || cluster === 'BROAD_INDEX') continue
      const frozen = frozenInputs[symbol]
      const passesStatic =
        observedRanking ||
        (frozen !== undefined &&
          frozen[0] <= defaultXenonIntradayCorePolicy.maxF3HalfSpreadBps &&
          frozen[1] >= defaultXenonIntradayCorePolicy.minTobUsd)
      if (!passesStatic) continue
      if (isStructurallyEligible(symbol, 'LONG')) structLongs.push(symbol)
      if (isStructurallyEligible(symbol, 'SHORT')) structShorts.push(symbol)
    }
    structurallyFeasible = (!needLong || structLongs.length > 0) && (!needShort || structShorts.length > 0)
    const longReadiness = needLong
      ? classifyMissingSymbolsReadiness(snapshot, structLongs)
      : DecisionReadinessReason.NoEligibleCandidate
    const shortReadiness = needShort
      ? classifyMissingSymbolsReadiness(snapshot, structShorts)
      : DecisionReadinessReason.NoEligibleCandidate
    readiness = longReadiness !== DecisionReadinessReason.NoEligibleCandidate ? longReadiness : shortReadiness
    message = 'Opening F3_W1A window is waiting for eligible paired LONG and SHORT quotes'
  }

  if (!structurallyFeasible) {
    if (liveLegs.length === 0) return proceed
    return {
      _tag: 'Wait',
      readiness: DecisionReadinessReason.NoEligibleCandidate,
      message: isF1
        ? 'Opening F1 basket cannot pair because the required opposite side is structurally blocked'
        : 'Opening F3_W1A basket cannot pair because the required opposite side is structurally blocked',
      availableAt: utcInstantFromEpochMillis(
        jevSignalDueAtMs(Date.parse(manifest.rangeEndAt) + jevSignalIntervalMs, protocol),
      ),
    }
  }

  return {
    _tag: 'Wait',
    readiness,
    message,
  }
}

export const classifyXenonOpeningPreflightWait = (input: {
  readonly observation: OpeningPrecommitObservation
  readonly planned: Result.Result.Success<ReturnType<typeof evaluateXenonPlanWithFullBasket>>
  readonly signalOptions?: JevTradingSignalOptions | undefined
}): XenonOpeningPrecommitDecision =>
  classifyOpeningWait({
    observation: input.observation,
    liveLegs: input.planned.featureContexts.map(({ order }) => ({
      symbol: order.symbol,
      tag: order.tag,
      side: order.side,
    })),
    signalOptions: input.signalOptions,
  })

export const classifyXenonOpeningBatchWait = (input: {
  readonly observation: OpeningPrecommitObservation
  readonly plan: JevBatchPlan
  readonly signalOptions?: JevTradingSignalOptions | undefined
}): XenonOpeningPrecommitDecision =>
  classifyOpeningWait({
    observation: input.observation,
    liveLegs: liveOpeningLegsFromPlan(input.plan),
    signalOptions: input.signalOptions,
  })
