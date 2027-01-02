import { Result } from 'effect'

import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { intradayAgeNanos, intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket } from '../market-hours'
import type { XenonOrderSide, XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { utcInstantFromEpochMillis } from '../time'
import { JevCandidatePlanStatus, type JevBatchPlan } from './batch'
import { jevSignalDueAtMs, jevSignalIntervalMs } from './observation-query'
import { JevPurpose, type JevPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import type { JevProtocol } from './protocol'
import type { JevTradingSignalOptions } from './trading-signals'
import type { XenonHistory } from './xenon-history'
import { openingDirectionalSetup, openingPairSetup } from './setups/incumbent'
import { incumbentLegByTag } from './setups/incumbent-metadata'
import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'
import { evaluateXenonPlanWithFullBasket, xenonDecisionWindow, type XenonSignalOptions } from './xenon-signals'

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
}

interface OpeningLeg {
  readonly symbol: string
  readonly tag: string
  readonly side: XenonOrderSide
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null

const liveOpeningLegsFromPlan = (plan: JevBatchPlan): OpeningLeg[] => {
  const legs: OpeningLeg[] = []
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

const evaluateF1Pairing = (legs: readonly OpeningLeg[], hedgeHeld: boolean, dirHeld: boolean) => {
  const evaluated = openingDirectionalSetup.evaluateOpeningPrecommit!({
    legs,
    hedgeHeld,
    dirHeld,
    filledLongs: 0,
    filledShorts: 0,
  })
  return {
    pairable: evaluated.pairable,
    needHedge: evaluated.needCompanion,
    needDir: evaluated.needPrimary,
  }
}

const evaluateF3Pairing = (legs: readonly OpeningLeg[], filledLongs: number, filledShorts: number) => {
  const evaluated = openingPairSetup.evaluateOpeningPrecommit!({
    legs,
    hedgeHeld: false,
    dirHeld: false,
    filledLongs,
    filledShorts,
  })
  return {
    pairable: evaluated.pairable,
    needLong: evaluated.needPrimary,
    needShort: evaluated.needCompanion,
  }
}

const isF1LegTag = (tag: string): boolean => incumbentLegByTag.get(tag)?.sleeveFamily === 'OPENING_TREND_BASKET'
const isF3PairLegTag = (tag: string): boolean => incumbentLegByTag.get(tag)?.isPairLeg === true
const isF1HedgeLegTag = (tag: string): boolean => incumbentLegByTag.get(tag)?.isHedgeLeg === true

const classifyOpeningWait = (input: {
  readonly observation: OpeningPrecommitObservation
  readonly liveLegs: readonly OpeningLeg[]
  readonly resolvedOptions?: XenonSignalOptions | undefined
  readonly signalOptions?: JevTradingSignalOptions | undefined
}): XenonOpeningPrecommitDecision => {
  const { observation, resolvedOptions, signalOptions } = input
  const { protocol, snapshot, portfolio, xenonFilledSymbols = [] } = observation
  const { manifest } = snapshot
  const structuralEligible = resolvedOptions?.structuralEligibleCandidate
  if (
    structuralEligible === undefined ||
    !isPaperXenonV60OrNewerProtocol(protocol) ||
    portfolio.purpose !== JevPurpose.Entry ||
    isContinuousMarket(manifest.calendar)
  ) {
    return proceed
  }
  const window = xenonDecisionWindow(manifest, protocol, 2)
  if (Result.isFailure(window) || window.success.originatingMinute !== 1) return proceed
  const { minute: signalMinute, originatingMinute } = window.success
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
  if (filledSet.size === 0 && signalMinute === originatingMinute + 2) return proceed

  const pinnedMega = xenonFilledSymbols.find((symbol) => portfolioRiskClusterForSymbol(symbol) === 'MEGACAP_TECH')
  const hedgeHeld = pinnedMega !== undefined
  const dirHeld = xenonFilledSymbols.some((symbol) => portfolioRiskClusterForSymbol(symbol) !== 'MEGACAP_TECH')
  let filledLongs = 0
  let filledShorts = 0
  for (const pos of heldPositions) {
    if (BigInt(pos.quantityAtoms) > 0n) filledLongs += 1
    else filledShorts += 1
  }

  const liveLegs = input.liveLegs.filter((leg) => !filledSet.has(leg.symbol) && heldSymbols?.has(leg.symbol) !== true)
  if (liveLegs.length > 0) {
    const hasF1 = liveLegs.some((leg) => isF1LegTag(leg.tag))
    const hasF3 = liveLegs.some((leg) => isF3PairLegTag(leg.tag))
    if (!hasF1 && !hasF3) return proceed
    if (hasF1 && evaluateF1Pairing(liveLegs, hedgeHeld, dirHeld).pairable) return proceed
    if (hasF3 && evaluateF3Pairing(liveLegs, filledLongs, filledShorts).pairable) return proceed
  }

  // Probe structural feasibility through the real planner with quote-neutral opening liquidity,
  // reusing already-resolved reentry, cooldown, history, and short-eligibility policy.
  const structuralPlan = evaluateXenonPlanWithFullBasket(
    {
      protocol,
      snapshot,
      portfolio,
      ...(observation.xenonHistory === undefined ? {} : { xenonHistory: observation.xenonHistory }),
      xenonFilledSymbols,
    },
    {
      ...resolvedOptions,
      ...(signalOptions?.featureFlags === undefined ? {} : { featureFlags: signalOptions.featureFlags }),
      assumeOpeningQuotesLiquid: true,
      eligibleCandidate: structuralEligible,
      eligibleF1Hedge: (order) =>
        pinnedMega !== undefined ? order.symbol === pinnedMega : structuralEligible(order.symbol, order.side),
    },
  )
  if (Result.isFailure(structuralPlan)) return proceed

  const structuralEnters = structuralPlan.success.orders.filter(
    (order): order is XenonPlannedEnterOrder => order.action === 'ENTER',
  )
  const structuralFullEnters = structuralPlan.success.fullOriginatingOrders.filter(
    (order): order is XenonPlannedEnterOrder => order.action === 'ENTER',
  )
  const isF1 =
    structuralFullEnters.some((order) => isF1LegTag(order.tag)) || liveLegs.some((leg) => isF1LegTag(leg.tag))
  const isF3W1a =
    !isF1 &&
    (structuralFullEnters.some((order) => isF3PairLegTag(order.tag)) || liveLegs.some((leg) => isF3PairLegTag(leg.tag)))
  if (!isF1 && !isF3W1a) return proceed

  const structuralPairable = isF1
    ? evaluateF1Pairing(structuralEnters, hedgeHeld, dirHeld).pairable
    : evaluateF3Pairing(structuralEnters, filledLongs, filledShorts).pairable

  if (!structuralPairable) {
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

  const candidates = manifest.candidateSymbols ?? protocol.candidateSymbols
  const isUnheldCandidate = (symbol: string) => !filledSet.has(symbol) && heldSymbols?.has(symbol) !== true

  if (isF1) {
    const { needHedge, needDir } = evaluateF1Pairing(liveLegs, hedgeHeld, dirHeld)
    const barHedge = structuralFullEnters.find((order) => isF1HedgeLegTag(order.tag))
    const barDir = structuralFullEnters.find((order) => !isF1HedgeLegTag(order.tag))
    const hedgeSide = barHedge?.side ?? (barDir === undefined ? undefined : barDir.side === 'SHORT' ? 'LONG' : 'SHORT')
    if (hedgeSide === undefined) return proceed
    const dirSide: XenonOrderSide = hedgeSide === 'SHORT' ? 'LONG' : 'SHORT'
    const structHedges = needHedge
      ? candidates.filter(
          (symbol) =>
            isUnheldCandidate(symbol) &&
            portfolioRiskClusterForSymbol(symbol) === 'MEGACAP_TECH' &&
            structuralEligible(symbol, hedgeSide),
        )
      : []
    const structDirs = needDir
      ? candidates.filter((symbol) => {
          if (!isUnheldCandidate(symbol)) return false
          const cluster = portfolioRiskClusterForSymbol(symbol)
          return (cluster === 'SEMICONDUCTORS' || cluster === 'BROAD_INDEX') && structuralEligible(symbol, dirSide)
        })
      : []
    const hedgeReadiness = needHedge
      ? classifyMissingSymbolsReadiness(snapshot, structHedges)
      : DecisionReadinessReason.NoEligibleCandidate
    const dirReadiness = needDir
      ? classifyMissingSymbolsReadiness(snapshot, structDirs)
      : DecisionReadinessReason.NoEligibleCandidate
    return {
      _tag: 'Wait',
      readiness: hedgeReadiness !== DecisionReadinessReason.NoEligibleCandidate ? hedgeReadiness : dirReadiness,
      message: needHedge
        ? 'Opening F1 window is waiting for an eligible megacap hedge quote'
        : 'Opening F1 window is waiting for an eligible paired directional quote',
    }
  }

  const { needLong, needShort } = evaluateF3Pairing(liveLegs, filledLongs, filledShorts)
  const nonEtfCandidates = candidates.filter((symbol) => {
    if (!isUnheldCandidate(symbol)) return false
    const cluster = portfolioRiskClusterForSymbol(symbol)
    return cluster !== undefined && cluster !== 'BROAD_INDEX'
  })
  const structLongs = needLong ? nonEtfCandidates.filter((symbol) => structuralEligible(symbol, 'LONG')) : []
  const structShorts = needShort ? nonEtfCandidates.filter((symbol) => structuralEligible(symbol, 'SHORT')) : []
  const longReadiness = needLong
    ? classifyMissingSymbolsReadiness(snapshot, structLongs)
    : DecisionReadinessReason.NoEligibleCandidate
  const shortReadiness = needShort
    ? classifyMissingSymbolsReadiness(snapshot, structShorts)
    : DecisionReadinessReason.NoEligibleCandidate
  return {
    _tag: 'Wait',
    readiness: longReadiness !== DecisionReadinessReason.NoEligibleCandidate ? longReadiness : shortReadiness,
    message: 'Opening F3_W1A window is waiting for eligible paired LONG and SHORT quotes',
  }
}

export const classifyXenonOpeningPreflightWait = (input: {
  readonly observation: OpeningPrecommitObservation
  readonly planned: Result.Result.Success<ReturnType<typeof evaluateXenonPlanWithFullBasket>>
  readonly resolvedOptions?: XenonSignalOptions | undefined
  readonly signalOptions?: JevTradingSignalOptions | undefined
}): XenonOpeningPrecommitDecision =>
  classifyOpeningWait({
    observation: input.observation,
    liveLegs: input.planned.featureContexts.map(({ order }) => ({
      symbol: order.symbol,
      tag: order.tag,
      side: order.side,
    })),
    resolvedOptions: input.resolvedOptions,
    signalOptions: input.signalOptions,
  })

export const classifyXenonOpeningBatchWait = (input: {
  readonly observation: OpeningPrecommitObservation
  readonly plan: JevBatchPlan
  readonly resolvedOptions?: XenonSignalOptions | undefined
  readonly signalOptions?: JevTradingSignalOptions | undefined
}): XenonOpeningPrecommitDecision =>
  classifyOpeningWait({
    observation: input.observation,
    liveLegs: liveOpeningLegsFromPlan(input.plan),
    resolvedOptions: input.resolvedOptions,
    signalOptions: input.signalOptions,
  })
