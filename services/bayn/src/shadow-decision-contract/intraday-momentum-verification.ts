import { Result, type Schema } from 'effect'

import { makeExecutionCalendarObservation } from '../cycle/construction'
import { intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { exchangeSessions, isContinuousMarket } from '../market-hours'
import { verifyIntradayMomentumDecisionEnvelope } from '../strategy/intraday-momentum/decision'
import { deriveIntradayMomentumSignalMetrics } from '../strategy/intraday-momentum/decision-core'
import {
  intradayMomentumSignalRejectionReasons,
  selectCanonicalIntradayMomentumSignals,
} from '../strategy/intraday-momentum/model'
import { defaultIntradayMomentumProtocolDocument } from '../strategy/intraday-momentum/protocol'
import type { RuntimeStrategyDecisionSchema } from '../strategy/runtime-decision'
import { TargetPlanStatus, type TargetPlanResultSchema } from '../target-planner/index'
import {
  compareCanonicalText,
  reconstructBoundIntradaySnapshot,
  sameStrings,
  type SnapshotExecutionMarketDataBinding,
} from './market-data-binding'
import type { ExecutionDecisionValidationMaterial } from './types'

export const executionBindingMatchesIntradayMomentumProtocol = (binding: SnapshotExecutionMarketDataBinding): boolean =>
  binding.universeId === defaultIntradayMomentumProtocolDocument.universeId &&
  binding.universeSymbolHash === defaultIntradayMomentumProtocolDocument.universeSymbolHash &&
  binding.universe.length === defaultIntradayMomentumProtocolDocument.universe.length &&
  binding.universe.every((symbol, index) => symbol === defaultIntradayMomentumProtocolDocument.universe[index]) &&
  binding.feed === defaultIntradayMomentumProtocolDocument.feed &&
  binding.delayClass === defaultIntradayMomentumProtocolDocument.delayClass &&
  binding.sourceTopics.bars === defaultIntradayMomentumProtocolDocument.sourceTopics.bars &&
  binding.sourceTopics.quotes === defaultIntradayMomentumProtocolDocument.sourceTopics.quotes &&
  binding.sourceTopics.trades === defaultIntradayMomentumProtocolDocument.sourceTopics.trades &&
  binding.maximumQuoteAgeMs === defaultIntradayMomentumProtocolDocument.maximumQuoteAgeMs &&
  (binding.candidateSymbols === undefined ||
    sameStrings(binding.candidateSymbols, defaultIntradayMomentumProtocolDocument.candidateSymbols))

export const intradayMomentumAllocationIssues = (
  targetPlan: typeof TargetPlanResultSchema.Type,
  strategyDecision: Extract<
    typeof RuntimeStrategyDecisionSchema.Type,
    { readonly schemaVersion: 'bayn.intraday-momentum.target.v3' }
  >,
): readonly Schema.FilterIssue[] => {
  const issues: Schema.FilterIssue[] = []
  const signalSymbols = strategyDecision.signals.map(({ symbol }) => symbol)
  const excludedCandidateSymbols = strategyDecision.excludedCandidates.map(({ symbol }) => symbol)
  const allCandidateSymbols = [...signalSymbols, ...excludedCandidateSymbols]
  const expectedCandidateSymbols: readonly string[] = defaultIntradayMomentumProtocolDocument.candidateSymbols
  if (
    new Set(signalSymbols).size !== signalSymbols.length ||
    signalSymbols.some((symbol) => !expectedCandidateSymbols.includes(symbol)) ||
    signalSymbols.some((symbol, index) => {
      const previous = index === 0 ? undefined : signalSymbols[index - 1]
      return previous !== undefined && previous > symbol
    }) ||
    new Set(excludedCandidateSymbols).size !== excludedCandidateSymbols.length ||
    excludedCandidateSymbols.some((symbol) => !expectedCandidateSymbols.includes(symbol)) ||
    !sameStrings(allCandidateSymbols.toSorted(compareCanonicalText), expectedCandidateSymbols)
  ) {
    issues.push({
      path: ['strategyDecision', 'signals'],
      issue:
        'intraday-momentum signals and exclusions must cover the source-controlled candidate universe exactly once',
    })
  }
  const benchmark = strategyDecision.benchmark
  const benchmarkAge = intradayAgeNanos(strategyDecision.observedAt, benchmark.quoteObservedAt)
  if (
    benchmark.symbol !== defaultIntradayMomentumProtocolDocument.benchmarkSymbol ||
    BigInt(benchmark.askPriceMicros) < BigInt(benchmark.bidPriceMicros) ||
    benchmark.bidSizeMicros === '0' ||
    benchmark.askSizeMicros === '0' ||
    benchmarkAge < 0n ||
    benchmarkAge > millisecondsAsNanos(defaultIntradayMomentumProtocolDocument.maximumQuoteAgeMs)
  ) {
    issues.push({
      path: ['strategyDecision', 'benchmark'],
      issue: 'intraday-momentum benchmark evidence must match the source-controlled fresh executable quote contract',
    })
  }
  const benchmarkPrices = {
    reference: BigInt(benchmark.referencePriceMicros),
    bid: BigInt(benchmark.bidPriceMicros),
    ask: BigInt(benchmark.askPriceMicros),
  }

  const canonicalSignals = strategyDecision.signals.map((signal, index) => {
    const derived = deriveIntradayMomentumSignalMetrics(
      {
        reference: BigInt(signal.referencePriceMicros),
        high: BigInt(signal.rangeHighPriceMicros),
        low: BigInt(signal.rangeLowPriceMicros),
        bid: BigInt(signal.bidPriceMicros),
        ask: BigInt(signal.askPriceMicros),
        trade: BigInt(signal.confirmationTradePriceMicros),
      },
      signal.symbol,
      benchmarkPrices,
    )
    const canonicalMetrics = Result.isFailure(derived) ? undefined : derived.success.metrics
    const canonicalExcessReturn = Result.isFailure(derived) ? undefined : derived.success.excessReturn
    if (
      canonicalMetrics === undefined ||
      canonicalExcessReturn === undefined ||
      signal.lookbackReturnBps !== canonicalMetrics.lookbackReturnBps ||
      signal.benchmarkReturnBps !== canonicalMetrics.benchmarkReturnBps ||
      signal.excessReturnBps !== canonicalMetrics.excessReturnBps ||
      signal.breakoutBps !== canonicalMetrics.breakoutBps ||
      signal.rangeLocationPpm !== canonicalMetrics.rangeLocationPpm ||
      signal.spreadBps !== canonicalMetrics.spreadBps ||
      signal.excessReturnNumerator !== String(canonicalExcessReturn.numerator) ||
      signal.excessReturnDenominator !== String(canonicalExcessReturn.denominator)
    ) {
      issues.push({
        path: ['strategyDecision', 'signals', index],
        issue: 'intraday-momentum signal metrics must match persisted price evidence',
      })
    }
    const canonicalSignal =
      canonicalMetrics === undefined || canonicalExcessReturn === undefined
        ? signal
        : {
            ...signal,
            ...canonicalMetrics,
            excessReturnNumerator: String(canonicalExcessReturn.numerator),
            excessReturnDenominator: String(canonicalExcessReturn.denominator),
          }
    const rejectionReasons = intradayMomentumSignalRejectionReasons(
      canonicalSignal,
      strategyDecision.observedAt,
      defaultIntradayMomentumProtocolDocument,
    )
    const eligible = rejectionReasons.length === 0
    if (!sameStrings(signal.rejectionReasons, rejectionReasons) || signal.eligible !== eligible) {
      issues.push({
        path: ['strategyDecision', 'signals', index, 'eligible'],
        issue: 'intraday-momentum eligibility must match source-controlled thresholds and persisted signal evidence',
      })
    }
    return Object.freeze({ ...canonicalSignal, eligible, rejectionReasons, rank: null })
  })
  const canonicalSelection = selectCanonicalIntradayMomentumSignals(
    canonicalSignals,
    defaultIntradayMomentumProtocolDocument.maximumPositions,
  )
  const canonicalSelectedSymbols = canonicalSelection.map(({ symbol }) => symbol)
  const canonicalRankBySymbol = new Map(canonicalSelectedSymbols.map((symbol, index) => [symbol, index + 1]))
  if (
    !sameStrings(strategyDecision.selectedSymbols, canonicalSelectedSymbols) ||
    strategyDecision.signals.some(({ symbol, rank }) => rank !== (canonicalRankBySymbol.get(symbol) ?? null))
  ) {
    issues.push({
      path: ['strategyDecision', 'selectedSymbols'],
      issue: 'intraday-momentum selection and ranks must match the canonical source-controlled signal ranking',
    })
  }

  if (targetPlan.status !== TargetPlanStatus.Blocked) {
    const targetSymbols = new Set(targetPlan.targets.map(({ symbol }) => symbol))
    const decisionSymbols = Object.entries(strategyDecision.targetWeights)
      .filter(([, weight]) => weight > 0)
      .map(([symbol]) => symbol)
    const missingDecisionTarget = decisionSymbols.some((symbol) => !targetSymbols.has(symbol))
    const invalidAdditionalTarget = targetPlan.targets.some(
      ({ symbol, targetWeight, currentQuantityAtoms }) =>
        !(symbol in strategyDecision.targetWeights) && (targetWeight !== 0 || BigInt(currentQuantityAtoms) === 0n),
    )
    if (missingDecisionTarget || invalidAdditionalTarget) {
      issues.push({
        path: ['targetPlan', 'targets'],
        issue:
          'intraday-momentum entry targets must retain every positive strategy weight and only add held close targets',
      })
    }
  }
  const selectedTargets = targetPlan.targets.filter(({ targetWeight }) => targetWeight > 0)
  if (selectedTargets.length > defaultIntradayMomentumProtocolDocument.maximumPositions) {
    issues.push({
      path: ['targetPlan', 'targets'],
      issue: 'intraday-momentum entry exceeds the source-controlled maximum position count',
    })
  }
  if (selectedTargets.length > 0) {
    const weightScale = 1_000_000
    const expectedWeight =
      Math.min(
        Math.floor(defaultIntradayMomentumProtocolDocument.maximumSymbolWeight * weightScale),
        Math.floor((defaultIntradayMomentumProtocolDocument.maximumGrossWeight * weightScale) / selectedTargets.length),
      ) / weightScale
    if (selectedTargets.some(({ targetWeight }) => targetWeight !== expectedWeight)) {
      issues.push({
        path: ['targetPlan', 'targets'],
        issue: 'intraday-momentum entry weights must match the source-controlled equal-weight allocation',
      })
    }
  }

  const plannedSymbols = selectedTargets.map(({ symbol }) => symbol).toSorted()
  const selectedSymbols = [...strategyDecision.selectedSymbols].sort()
  if (
    targetPlan.targets.length > 0 &&
    (plannedSymbols.length !== selectedSymbols.length ||
      plannedSymbols.some((symbol, index) => symbol !== selectedSymbols[index]))
  ) {
    issues.push({
      path: ['targetPlan', 'targets'],
      issue: 'intraday-momentum entry targets must exactly match the persisted selected signals',
    })
  }
  if (selectedTargets.some(({ symbol, targetWeight }) => strategyDecision.targetWeights[symbol] !== targetWeight)) {
    issues.push({
      path: ['targetPlan', 'targets'],
      issue: 'intraday-momentum entry target weights must exactly match the persisted strategy decision',
    })
  }
  return issues
}

export const intradayMomentumSnapshotEvidenceIssues = (
  document: ExecutionDecisionValidationMaterial,
  binding: SnapshotExecutionMarketDataBinding,
): readonly Schema.FilterIssue[] => {
  const rows = document.decisionMarketDataRows
  if (rows === undefined) {
    return [
      {
        path: ['decisionMarketDataRows'],
        issue: 'intraday-momentum entry requires the exact archive rows that produced its strategy decision',
      },
    ]
  }
  const snapshot = reconstructBoundIntradaySnapshot(binding, rows)
  if (snapshot === undefined) {
    return [
      {
        path: ['decisionMarketDataRows'],
        issue: 'intraday-momentum archive rows must reproduce the exact bound market-data snapshot',
      },
    ]
  }
  if (isContinuousMarket(binding.calendar))
    return [{ path: ['calendar'], issue: 'the retired equity research strategy cannot consume crypto' }]
  const session = exchangeSessions(binding.calendar).find(({ date }) => date === binding.sessionDate)
  const executionCalendar =
    session === undefined
      ? undefined
      : makeExecutionCalendarObservation({
          schemaVersion: binding.calendar.schemaVersion,
          source: binding.calendar.source,
          ...session,
        })
  if (session === undefined || executionCalendar === undefined || Result.isFailure(executionCalendar)) {
    return [
      {
        path: ['bindings', 'executionMarketData', 'calendar'],
        issue: 'intraday-momentum snapshot evidence requires its exact verified execution calendar',
      },
    ]
  }
  const reproduced = verifyIntradayMomentumDecisionEnvelope(
    {
      snapshot,
      session: {
        sessionDate: binding.sessionDate,
        openAt: session.openAt,
        closeAt: session.closeAt,
        calendarHash: executionCalendar.success.executionCalendarHash,
      },
    },
    defaultIntradayMomentumProtocolDocument,
    document.bindings.strategyDecisionHash,
  )
  if (Result.isFailure(reproduced)) {
    return [
      {
        path: ['strategyDecision'],
        issue: 'intraday-momentum strategy decision must be reproduced from its exact verified archive rows',
      },
    ]
  }
  return []
}
