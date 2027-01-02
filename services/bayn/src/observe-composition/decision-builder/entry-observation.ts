import { Clock, Effect, Option, Result } from 'effect'

import { BrokerReadError } from '../../broker/alpaca/failures'
import { BrokerRead } from '../../broker/alpaca/model'
import { unusedEntryExpiresAt } from '../../cycle/entry-admission'
import { marketCalendarQueryFromSession } from '../../cycle/runner/calendar-decisions'
import { DecisionReadinessReason, snapshotReadiness } from '../../cycle/runner/readiness'
import { equityClockSession } from '../../equity-hours'
import { OperationalError, operationalError } from '../../errors'
import { Authority } from '../../execution/contracts'
import { equityShortIsEligible, readEquityShortEligibility } from '../../execution/equity-short'
import { reconciledProtectionActivity } from '../../execution/reconciled-protection-orders'
import {
  bindCycleExecutionSession,
  type ExecutionSessionBinding,
  type ExecutionSessionBindingFailure,
} from '../../execution-session'
import { defaultBaynFeatureFlags } from '../../feature-flags/catalog'
import { readBaynFeatureFlagsSnapshot } from '../../feature-flags/service'
import { canSelectXenonTripleRisk } from '../../jev/protocol-schema'
import { type JevProtocolMaterial } from '../../jev/protocol'
import { rollingEntryRejection } from '../../jev/rolling-entry-confirmation'
import { jevSignalDueAtMs, jevSignalIntervalMs, jevSignalWindowEndMs } from '../../jev/observation-query'
import { isPaperXenonV60OrNewerProtocol } from '../../jev/xenon-rolling-flags'
import { hasPostStopCooldownProtocol, isJevProtocolV60OrNewer, isXenonProtocol } from '../../jev/protocol-features'
import { nextXenonEntryWindowDueAtMs } from '../../jev/xenon-window'
import { decodeJevPortfolio, JevPurpose, type JevPortfolio } from '../../jev/portfolio'
import {
  defaultSessionReentryPolicy,
  evaluateResolvedSessionReentryGate,
  hasPositiveFilledBrokerOrders,
  isXenonSessionReentryGateProtocol,
  pickSessionReentrySourceOptions,
  resolveCausalSessionReentry,
  type SessionReentryFeeModel,
} from '../../jev/session-reentry-policy'
import {
  filterSessionStoppedSidesForSession,
  isSideInPostStopCooldown,
  postStopCooldownWindowForProtocol,
} from '../../jev/session-stop-cooldown'
import {
  compileJevEntry,
  ConsumedJevAbstentions,
  jevAbstentionFeatureFlagsKey,
  JevAwaitingEvidence,
  JevAwaitingFreshWindow,
  jevObservationQuery,
  jevPricingQuery,
  materializeCompiledJevEntryBindings,
  ShortEligibilityMetadataCache,
} from '../../jev/runtime'
import type { IntradaySnapshotQuery } from '../../market-data/intraday/model'
import { isIntradaySnapshotPending } from '../../market-data/intraday/pending'
import { compareIntradayInstants } from '../../market-data/intraday/time'
import { isUtcSourceTimestamp } from '../../schemas'
import {
  continuousMarketHours,
  isContinuousMarket,
  regularEquitySessionCloseAt,
  regularEquitySessions,
  type MarketHours,
} from '../../market-hours'
import type { ReconciliationPassResult } from '../../reconciler'
import { accountEntryProtectionReasons, BrokerMode, entryQuoteExpiresAtMillis, type Policy } from '../../risk'
import { reconciledStateHash } from '../../reconciliation/broker-model'
import { reconciliationLastEquityMicros } from '../../reconciliation/broker-reconciler-program'
import { isIntradayAlphaRuntime, supportsConcurrentDisjointPositions } from '../../strategy'
import { isShortExitPlan } from '../../strategy/funded-exit-plan'
import { protectedEntryExpiresAtMs, protectedEntryShortEligibility } from '../../strategy/runtime-decision'
import { accountTradingDate, currentUtcInstant, utcInstantFromEpochMillis } from '../../time'
import { CandidateObservationStore } from '../candidate-observation'
import type { EntryObservation } from '../entry-observation'
import { loadIntradaySnapshot } from '../intraday-market-data'
import {
  compositionFailure,
  nativeJevProtocol,
  ObserveDecisionAwaitingSignal,
  reconciliationOperationalError,
  type ClosePlanningState,
  type CompiledObserveStrategyDecision,
  type CycleCalendarQueryFailure,
  type DecisionAuthorityRequirement,
  type JevDecisionServices,
  type ObserveAuthorityObservation,
  type ObserveDecisionCompositionFailure,
  type ObserveDecisionFacts,
  type ObserveDecisionInput,
  type ObserveDecisionReadPreparation,
} from './contracts'

/**
 * Minimum remaining execution-quote TTL required to submit a live entry order without guaranteed
 * risk-expiry collapse during dispatch/broker RTT (e.g. Dec 24 TSLA #2 entered with 1,002ms left).
 */
export const MINIMUM_ENTRY_QUOTE_EXECUTION_HEADROOM_MS = 2_000 as const

const entryCooldownSessionDate = (cycle: ObserveDecisionInput<unknown>['cycle'], timestamp: string): string =>
  cycle.window.executionCalendarSchemaVersion === 'bayn.continuous-market-hours.v1'
    ? accountTradingDate(timestamp)
    : cycle.identity.executionSessionDate

export const prepareObserveDecisionReads = <R>(
  input: ObserveDecisionInput<R>,
): Result.Result<ObserveDecisionReadPreparation, CycleCalendarQueryFailure | ObserveDecisionCompositionFailure> => {
  return Result.map(
    marketCalendarQueryFromSession(input.cycle.identity.executionSessionDate),
    (marketCalendarQuery) => ({
      schemaVersion: 'bayn.observe-decision-read-preparation.v2' as const,
      marketCalendarQuery,
    }),
  )
}

export const validateEntryDecisionContext = <R>(
  input: ObserveDecisionInput<R>,
  facts: Pick<ObserveDecisionFacts, 'reconciliation' | 'evaluatedAt'>,
): Result.Result<void, ObserveDecisionCompositionFailure | ObserveDecisionAwaitingSignal> => {
  if (
    facts.reconciliation.riskContext.tradingDate !==
    (input.cycle.window.executionCalendarSchemaVersion === 'bayn.continuous-market-hours.v1'
      ? accountTradingDate(facts.evaluatedAt)
      : input.cycle.identity.executionSessionDate)
  ) {
    return Result.fail(
      compositionFailure(
        'cycle-binding',
        'same-pass reconciliation risk context is not from the execution session date',
      ),
    )
  }
  if (Date.parse(facts.evaluatedAt) >= unusedEntryExpiresAt(input.cycle)) {
    return Result.fail(
      new ObserveDecisionAwaitingSignal({
        message: 'Entry admission expired during reconciliation',
        readiness: {
          reason: DecisionReadinessReason.NoEligibleCandidate,
          message: 'The unused entry lease has expired',
        },
        observedAt: facts.evaluatedAt,
        submissionCutoffAt: input.cycle.window.submissionCutoffAt,
      }),
    )
  }
  return Result.succeed(undefined)
}

export const requireEntryTurnoverCapacity = <R>(
  input: ObserveDecisionInput<R>,
  facts: Pick<ObserveDecisionFacts, 'reconciliation' | 'evaluatedAt'>,
  requiredAuthority: DecisionAuthorityRequirement,
): Result.Result<void, ObserveDecisionAwaitingSignal> =>
  requiredAuthority === Authority.Execution &&
  input.policy.maxDailyTradedNotionalMicros !== null &&
  BigInt(facts.reconciliation.riskContext.dailyTradedNotionalMicros) >=
    BigInt(input.policy.maxDailyTradedNotionalMicros)
    ? Result.fail(
        new ObserveDecisionAwaitingSignal({
          message: 'The daily turnover budget is exhausted; new entries await fresh session capacity',
          readiness: {
            reason: DecisionReadinessReason.TurnoverBudgetExhausted,
            message: 'The daily turnover budget is exhausted; new entries await fresh session capacity',
          },
          observedAt: facts.evaluatedAt,
          submissionCutoffAt: input.cycle.window.submissionCutoffAt,
        }),
      )
    : Result.succeed(undefined)

export const requireDecisionAuthority = (
  result: ReconciliationPassResult,
  policy: Policy,
  authorityGenerationHash: string,
  required: DecisionAuthorityRequirement,
): Result.Result<ObserveAuthorityObservation, ObserveDecisionCompositionFailure> => {
  const authority = result.riskContext.authority
  if (
    authority === null ||
    result.riskContext.authorityObservedAt === null ||
    authority.generationHash !== authorityGenerationHash ||
    authority.maximum !== required ||
    authority.effective !== required ||
    result.brokerState.account.accountId !== policy.accountId
  ) {
    return Result.fail(
      compositionFailure(
        'observe-authority',
        `same-pass reconciliation did not return the configured ${required} authority`,
      ),
    )
  }
  return Result.succeed({ authority, observedAt: result.riskContext.authorityObservedAt })
}

export const requireMutationAuthorityGeneration = (
  result: ClosePlanningState,
  policy: Policy,
  authorityGenerationHash: string,
): Result.Result<ObserveAuthorityObservation, ObserveDecisionCompositionFailure> => {
  const authority = result.riskContext.authority
  if (
    authority === null ||
    result.riskContext.authorityObservedAt === null ||
    authority.generationHash !== authorityGenerationHash ||
    authority.maximum !== Authority.Execution ||
    result.brokerState.account.accountId !== policy.accountId
  ) {
    return Result.fail(
      compositionFailure(
        'observe-authority',
        'same-pass reconciliation did not return the configured execution authority generation',
      ),
    )
  }
  return Result.succeed({ authority, observedAt: result.riskContext.authorityObservedAt })
}

export const prepareExecutionSessionBinding = <R>(
  input: ObserveDecisionInput<R>,
  facts: ObserveDecisionFacts,
): Result.Result<
  ExecutionSessionBinding,
  ExecutionSessionBindingFailure | ObserveDecisionCompositionFailure | ObserveDecisionAwaitingSignal
> => {
  const context = validateEntryDecisionContext(input, facts)
  if (Result.isFailure(context)) return Result.fail(context.failure)
  const stateHash = reconciledStateHash(facts.reconciliation.brokerState)
  if (Result.isFailure(stateHash)) {
    return Result.fail(
      compositionFailure(
        'reconciled-state-hash',
        'same-pass reconciled broker state is not canonicalizable',
        stateHash.failure,
      ),
    )
  }
  const common = {
    cycle: input.cycle,
    planningBrokerState: {
      observedAt: facts.reconciliation.brokerState.reconciliation.reconciledAt,
      contentHash: stateHash.success,
    },
    calendar: facts.calendar.value,
    executionModel: input.executionModel,
  }
  return bindCycleExecutionSession({
    ...common,
    executionSessionDate: input.cycle.identity.executionSessionDate,
  })
}

export const readObserveDecisionFacts = <R>(
  input: ObserveDecisionInput<R>,
  preparation: ObserveDecisionReadPreparation,
  requiredAuthority: DecisionAuthorityRequirement,
): Effect.Effect<
  { readonly facts: ObserveDecisionFacts; readonly portfolio: JevPortfolio },
  OperationalError | ObserveDecisionCompositionFailure | ObserveDecisionAwaitingSignal,
  BrokerRead | R
> =>
  Effect.gen(function* () {
    const checkedAt = yield* currentUtcInstant
    const admissionExpiresAt = unusedEntryExpiresAt(input.cycle)
    if (Date.parse(checkedAt) >= admissionExpiresAt) {
      yield* Effect.logInfo('Entry admission expired before broker reconciliation; skipping pre-inference reads').pipe(
        Effect.annotateLogs({
          cycleId: input.cycle.identity.cycleId,
          checkedAt,
          admissionExpiresAt: utcInstantFromEpochMillis(admissionExpiresAt),
        }),
      )
      return yield* new ObserveDecisionAwaitingSignal({
        message: 'Entry admission expired before reconciliation',
        readiness: {
          reason: DecisionReadinessReason.NoEligibleCandidate,
          message: 'The unused entry lease has expired',
        },
        observedAt: checkedAt,
        submissionCutoffAt: input.cycle.window.submissionCutoffAt,
      })
    }
    const readCoreFacts = Effect.gen(function* () {
      const reconciliation = yield* input.reconcile.pipe(Effect.mapError(reconciliationOperationalError))
      const evaluatedAt = yield* currentUtcInstant
      yield* Effect.fromResult(
        requireDecisionAuthority(reconciliation, input.policy, input.authorityGenerationHash, requiredAuthority),
      )
      yield* Effect.fromResult(validateEntryDecisionContext(input, { reconciliation, evaluatedAt }))
      if (reconciliation.riskContext.unknownMutationCount !== 0)
        return yield* operationalError({
          component: 'strategy',
          operation: 'current-decision',
          message: 'Unresolved broker mutations prevent Jev entry',
        })
      const concurrentEntry = supportsConcurrentDisjointPositions(input.strategy)
      const stoppedSides = filterSessionStoppedSidesForSession(
        reconciliation.sessionStoppedSides,
        entryCooldownSessionDate(input.cycle, evaluatedAt),
      )
      const isV60Paper = isPaperXenonV60OrNewerProtocol(input.strategy.definition.parameters)
      const lastEquityMicros = reconciliationLastEquityMicros(reconciliation)
      const entryRiskBudget =
        requiredAuthority === Authority.Execution &&
        isV60Paper &&
        input.policy.schemaVersion === 'bayn.execution-risk-policy.v8' &&
        reconciliation.riskContext.sessionDrawdown !== undefined
          ? {
              sessionDrawdown: reconciliation.riskContext.sessionDrawdown,
              dayStartEquityMicros: reconciliation.riskContext.dayStartEquityMicros,
              peakEquityMicros: reconciliation.riskContext.peakEquityMicros,
              maxDailyLossMicros: input.policy.maxDailyLossMicros,
              maxDrawdownMicros: input.policy.maxDrawdownMicros,
              ...(lastEquityMicros === undefined ? {} : { lastEquityMicros }),
            }
          : undefined
      const portfolio = yield* Effect.fromResult(
        decodeJevPortfolio({
          purpose: JevPurpose.Entry,
          brokerState: reconciliation.brokerState,
          ...(isV60Paper ? reconciledProtectionActivity(reconciliation) : {}),
          ...(concurrentEntry ? { concurrentDisjointPositions: true as const } : {}),
          ...(stoppedSides.length > 0 ? { sessionStoppedSides: stoppedSides } : {}),
          ...(entryRiskBudget === undefined ? {} : { entryRiskBudget }),
        }),
      ).pipe(
        Effect.mapError((cause) =>
          operationalError({
            component: 'strategy',
            operation: 'current-decision',
            message: 'Native Jev decision could not be constructed',
            cause,
          }),
        ),
      )
      if (requiredAuthority === Authority.Execution) {
        const reasons = accountEntryProtectionReasons(
          {
            accountEquityMicros: BigInt(portfolio.brokerState.account.equityMicros),
            dayStartEquityMicros: BigInt(reconciliation.riskContext.dayStartEquityMicros),
            peakEquityMicros: BigInt(reconciliation.riskContext.peakEquityMicros),
          },
          input.policy,
        )
        if (reasons.length > 0) {
          const message = `Existing account limits block new entries: ${reasons.join(', ')}`
          return yield* new ObserveDecisionAwaitingSignal({
            message,
            readiness: { reason: DecisionReadinessReason.AccountProtection, message },
            observedAt: evaluatedAt,
            submissionCutoffAt: input.cycle.window.submissionCutoffAt,
          })
        }
      }
      yield* Effect.fromResult(requireEntryTurnoverCapacity(input, { reconciliation, evaluatedAt }, requiredAuthority))
      const brokerRead = yield* BrokerRead
      const readCalendar: Effect.Effect<{ readonly value: MarketHours }, OperationalError> =
        input.cycle.window.executionCalendarSchemaVersion === 'bayn.continuous-market-hours.v1'
          ? Effect.succeed({ value: continuousMarketHours })
          : brokerRead.marketCalendar(preparation.marketCalendarQuery).pipe(
              Effect.mapError((cause) =>
                operationalError({
                  component: 'market-data',
                  operation: 'market-calendar',
                  message: 'execution-session calendar read failed',
                  cause,
                }),
              ),
            )
      const calendar = yield* readCalendar
      return { calendar, reconciliation, portfolio }
    })
    const { core, requestedFeatureFlags } = yield* Effect.all(
      {
        core: readCoreFacts,
        requestedFeatureFlags: readBaynFeatureFlagsSnapshot,
      },
      { concurrency: 2 },
    )
    return {
      facts: {
        schemaVersion: 'bayn.observe-decision-facts.v2' as const,
        calendar: core.calendar,
        reconciliation: core.reconciliation,
        evaluatedAt: yield* currentUtcInstant,
        requestedFeatureFlags,
      },
      portfolio: core.portfolio,
    }
  })

const snapshotQueryReadiness = (query: IntradaySnapshotQuery) => ({
  rangeStartAt: query.rangeStartAt,
  rangeEndAt: query.rangeEndAt,
  symbols: query.symbols ?? query.universe,
})

const classifyIntradayEntrySnapshotFailure = (
  cause: OperationalError,
  observedAt: string,
  submissionCutoffAt: string,
  query: IntradaySnapshotQuery,
  cycleId: string,
) =>
  Effect.gen(function* () {
    const snapshotFailure = cause.cause
    if (!isIntradaySnapshotPending(snapshotFailure)) return cause
    const previous = yield* (yield* CandidateObservationStore).latestJevWindowEnd({
      cycleId,
      purpose: JevPurpose.Entry,
    })
    return new ObserveDecisionAwaitingSignal({
      message: snapshotFailure.message,
      readiness: {
        ...snapshotReadiness(snapshotFailure),
        snapshotQuery: {
          ...snapshotQueryReadiness(query),
          ...(Option.isSome(previous) ? { previousWindowEndAt: previous.value } : {}),
        },
      },
      observedAt,
      submissionCutoffAt,
    })
  })

// Only exact sealed V60/V61 PAPER protocols under an execution-mode v8 policy with verified
// Execution authority and matching account binding receive the normalized 210bp sizing profile.
const admitsV60PaperSizing = (input: {
  readonly protocol: JevProtocolMaterial
  readonly policy: Policy
  readonly reconciliation: ReconciliationPassResult
  readonly portfolio: JevPortfolio
  readonly authorityGenerationHash: string
  readonly requiredAuthority: DecisionAuthorityRequirement
}): boolean =>
  input.requiredAuthority === Authority.Execution &&
  isPaperXenonV60OrNewerProtocol(input.protocol) &&
  canSelectXenonTripleRisk(input.protocol) &&
  input.policy.schemaVersion === 'bayn.execution-risk-policy.v8' &&
  input.policy.brokerMode === BrokerMode.Execution &&
  input.portfolio.brokerState.account.accountId === input.policy.accountId &&
  Result.isSuccess(
    requireDecisionAuthority(input.reconciliation, input.policy, input.authorityGenerationHash, Authority.Execution),
  )

const resolveReconciledReentry = (
  reconciliation: ReconciliationPassResult,
  sessionDate: string,
  cutoffAt: string,
  feeModel: SessionReentryFeeModel,
) => {
  const { account, orders, positions } = reconciliation.brokerState
  return Effect.fromResult(
    resolveCausalSessionReentry({
      ...pickSessionReentrySourceOptions(reconciliation),
      sessionDate,
      accountId: account.accountId,
      cutoffAt,
      cutoffInclusive: true,
      feeModel,
      expectedPositions: positions,
      requireCompletePositionCoverage: true,
      brokerOrders: orders,
      requireSource:
        hasPositiveFilledBrokerOrders(orders) || positions.some((position) => BigInt(position.quantityAtoms) !== 0n),
    }),
  ).pipe(
    Effect.mapError((cause) =>
      operationalError({
        component: 'strategy',
        operation: 'current-decision',
        message: `Session reentry round-trip derivation failed: ${cause.message}`,
        cause,
      }),
    ),
  )
}

const canReuseInitialReentryHistoryAtPricingCut = (
  reconciliation: ReconciliationPassResult,
  sessionDate: string,
  initialCut: string,
  pricingAt: string,
): boolean => {
  if (initialCut === pricingAt) return true
  if (
    !isUtcSourceTimestamp(initialCut) ||
    !isUtcSourceTimestamp(pricingAt) ||
    accountTradingDate(pricingAt) !== sessionDate ||
    compareIntradayInstants(initialCut, pricingAt) > 0
  )
    return false
  const hasTimestampAfterInitialCut = (value: string | undefined) =>
    value !== undefined && (!isUtcSourceTimestamp(value) || compareIntradayInstants(value, initialCut) > 0)
  for (const fill of reconciliation.sessionFills ?? []) {
    if (hasTimestampAfterInitialCut(fill.occurredAt) || hasTimestampAfterInitialCut(fill.availableAt)) return false
  }
  for (const fill of reconciliation.sessionPriorFills ?? []) {
    if (hasTimestampAfterInitialCut(fill.occurredAt) || hasTimestampAfterInitialCut(fill.availableAt)) return false
  }
  for (const fee of reconciliation.sessionEquityFees ?? []) {
    if (hasTimestampAfterInitialCut(fee.availableAt)) return false
  }
  for (const trip of reconciliation.sessionClosedRoundTrips ?? []) {
    if (hasTimestampAfterInitialCut(trip.closedAt)) return false
  }
  return true
}

export const compileObserveStrategyDecision = <R>(
  input: ObserveDecisionInput<R>,
  initialFacts: ObserveDecisionFacts,
  executionSession: ExecutionSessionBinding,
  requiredAuthority: DecisionAuthorityRequirement,
  portfolio: JevPortfolio,
  observeEntry: EntryObservation,
): Effect.Effect<
  { readonly compiled: CompiledObserveStrategyDecision; readonly facts: ObserveDecisionFacts },
  OperationalError | ObserveDecisionAwaitingSignal | ObserveDecisionCompositionFailure,
  JevDecisionServices | R
> => {
  const admissionExpiresAt = unusedEntryExpiresAt(input.cycle)
  const protocolResult = nativeJevProtocol(input.strategy)
  return Effect.gen(function* () {
    const marketData = input.intradayMarketData
    if (marketData === undefined)
      return yield* operationalError({
        component: 'market-data',
        operation: 'current-decision',
        message: 'Jev requires the native market-data reader',
      })
    const protocol = yield* Effect.fromResult(protocolResult)
    const candidateQuery = yield* Effect.fromResult(
      jevObservationQuery(
        input.cycle,
        protocol,
        executionSession.calendar,
        initialFacts.evaluatedAt,
        JevPurpose.Entry,
        undefined,
        !isIntradayAlphaRuntime(input.strategy),
      ),
    )
    const query = candidateQuery
    const observationInput = {
      cycleId: input.cycle.identity.cycleId,
      authorityGenerationHash: input.authorityGenerationHash,
      protocol,
      portfolio,
    }
    const loadSnapshot = (query: IntradaySnapshotQuery) =>
      Effect.suspend(() => loadIntradaySnapshot(marketData, query)).pipe(
        Effect.catch((cause) =>
          classifyIntradayEntrySnapshotFailure(
            cause,
            initialFacts.evaluatedAt,
            input.cycle.window.submissionCutoffAt,
            query,
            input.cycle.identity.cycleId,
          ).pipe(Effect.flatMap(Effect.fail)),
        ),
      )
    const requestedFlags = initialFacts.requestedFeatureFlags ?? (yield* readBaynFeatureFlagsSnapshot)
    const v60PaperEntitled = admitsV60PaperSizing({
      protocol,
      policy: input.policy,
      reconciliation: initialFacts.reconciliation,
      portfolio,
      authorityGenerationHash: input.authorityGenerationHash,
      requiredAuthority,
    })
    const featureFlags = v60PaperEntitled
      ? Object.freeze({
          xenonTripleRisk: true,
          xenonObservedRanking: requestedFlags.xenonObservedRanking,
        })
      : defaultBaynFeatureFlags
    const reentryGateActive = isXenonSessionReentryGateProtocol(protocol)
    yield* Effect.annotateCurrentSpan('bayn.feature_flags.xenon_triple_risk', featureFlags.xenonTripleRisk)
    yield* Effect.annotateCurrentSpan('bayn.feature_flags.xenon_observed_ranking', featureFlags.xenonObservedRanking)
    const initialCut = initialFacts.reconciliation.brokerState.reconciliation.reconciledAt
    const { snapshot, decision } = yield* observeEntry({
      strategy: input.strategy,
      query,
      observation: observationInput,
      calendar: executionSession.calendar,
      sessionDate: input.cycle.identity.executionSessionDate,
      observedAt: initialFacts.evaluatedAt,
      admissionExpiresAt,
      featureFlags,
      ...pickSessionReentrySourceOptions(initialFacts.reconciliation),
      ...(marketData.hasEntryFeature === undefined ? {} : { hasEntryFeature: marketData.hasEntryFeature }),
      loadSnapshot,
    })
    const hasCoHeldPositions =
      supportsConcurrentDisjointPositions(input.strategy) &&
      portfolio.brokerState.positions.some((position) => BigInt(position.quantityAtoms) !== 0n)
    const nextMinuteDueMs = jevSignalDueAtMs(Date.parse(query.rangeEndAt) + jevSignalIntervalMs, protocol)
    const nextWindowDueMs = isIntradayAlphaRuntime(input.strategy)
      ? undefined
      : isXenonProtocol(protocol) && !isContinuousMarket(executionSession.calendar)
        ? (() => {
            const regularSession = regularEquitySessions(executionSession.calendar).find(
              (entry) => entry.date === input.cycle.identity.executionSessionDate,
            )
            if (regularSession === undefined) return nextMinuteDueMs
            const nextDue = nextXenonEntryWindowDueAtMs(regularSession, protocol, nextMinuteDueMs)
            const closeCutoffMs = Date.parse(regularSession.closeAt) - protocol.entryCutoffMinutesBeforeClose * 60_000
            return nextDue !== null && nextDue < closeCutoffMs ? nextDue : null
          })()
        : nextMinuteDueMs
    const leaseCoversNextWindow =
      !isXenonProtocol(protocol) ||
      (nextWindowDueMs !== null &&
        (nextWindowDueMs === undefined || nextWindowDueMs + protocol.inferenceValidityMs <= admissionExpiresAt))
    // The observation is durable. An empty concurrent attempt can expire without settling another cycle's protection.
    // A flat Xenon attempt whose lease cannot cover the next signal window finalizes as NO_TRADE instead of
    // blocking the next completed-bar boundary until unused-entry expiry.
    if (
      decision.selectedSymbols.length === 0 &&
      (hasCoHeldPositions ||
        (leaseCoversNextWindow &&
          admissionExpiresAt - Date.parse(decision.decidedAt) > (input.decisionFinalizationHeadroomMs ?? 0)))
    ) {
      const decidedAtMs = Date.parse(decision.decidedAt)
      if ('batchPlan' in decision.evidence && decision.evidence.batchPlan !== undefined) {
        const abstentionTracker = yield* ConsumedJevAbstentions
        abstentionTracker?.markConsumed(
          decision.evidence.batchPlan.batchId,
          jevAbstentionFeatureFlagsKey(featureFlags),
          Date.parse(decision.evidence.batchPlan.expiresAt),
          decidedAtMs,
        )
      }
      // Defer market wakes until the next signal window when known (or admissionExpiresAt when the lease
      // cannot cover the next window's inference interval). Held positions still forward market wakes
      // independently via controller.ts so quote-driven protection is never delayed.
      const availableAt =
        nextWindowDueMs === null
          ? admissionExpiresAt > decidedAtMs
            ? utcInstantFromEpochMillis(admissionExpiresAt)
            : undefined
          : nextWindowDueMs !== undefined &&
              nextWindowDueMs + protocol.inferenceValidityMs > admissionExpiresAt &&
              admissionExpiresAt > decidedAtMs
            ? utcInstantFromEpochMillis(admissionExpiresAt)
            : nextWindowDueMs !== undefined && nextWindowDueMs > decidedAtMs && nextWindowDueMs < admissionExpiresAt
              ? utcInstantFromEpochMillis(nextWindowDueMs)
              : undefined
      return yield* new JevAwaitingEvidence({
        message: 'Jev entry remains armed for a qualifying fresh signal',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
        ...(availableAt === undefined ? {} : { availableAt }),
        entryAbstention: decision,
      })
    }
    const rejection = rollingEntryRejection(decision, snapshot)
    if (rejection !== undefined)
      return yield* new JevAwaitingEvidence({
        message: rejection,
        readiness: DecisionReadinessReason.NoEligibleCandidate,
      })
    const pricingReconciliation =
      decision.selectedSymbols.length === 0 || input.reconcileForPricing === undefined
        ? undefined
        : yield* input
            .reconcileForPricing(protocol.maximumQuoteAgeMs)
            .pipe(Effect.mapError(reconciliationOperationalError))
    const reconciliation =
      pricingReconciliation?.reconciliation ??
      (yield* input.reconcile.pipe(Effect.mapError(reconciliationOperationalError)))
    const concurrentEntry = supportsConcurrentDisjointPositions(input.strategy)
    const refreshedSessionDate = entryCooldownSessionDate(
      input.cycle,
      reconciliation.brokerState.reconciliation.reconciledAt,
    )
    const refreshedStoppedSides = filterSessionStoppedSidesForSession(
      reconciliation.sessionStoppedSides,
      refreshedSessionDate,
    )
    if (reconciliation !== initialFacts.reconciliation) {
      yield* Effect.fromResult(
        decodeJevPortfolio({
          purpose: JevPurpose.Entry,
          brokerState: reconciliation.brokerState,
          ...(concurrentEntry ? { concurrentDisjointPositions: true as const } : {}),
          ...(refreshedStoppedSides.length > 0 ? { sessionStoppedSides: refreshedStoppedSides } : {}),
        }),
      )
    }
    if (reconciliation.riskContext.unknownMutationCount !== 0)
      return yield* operationalError({
        component: 'strategy',
        operation: 'current-decision',
        message: 'Broker mutations changed during Jev inference',
      })
    if (
      concurrentEntry &&
      decision.selectedSymbols.some((symbol) =>
        reconciliation.brokerState.positions.some(
          (position) => position.symbol === symbol && BigInt(position.quantityAtoms) !== 0n,
        ),
      )
    )
      return yield* operationalError({
        component: 'strategy',
        operation: 'current-decision',
        message: 'Selected symbol position opened during Jev inference',
      })
    if (
      (reentryGateActive || reconciliation !== initialFacts.reconciliation) &&
      hasPostStopCooldownProtocol(protocol) &&
      decision.selectedSymbols.some((symbol) => {
        const plan = decision.exitPolicy.plans[symbol]
        if (plan === undefined) return false
        const side = isShortExitPlan(plan) ? 'SHORT' : 'LONG'
        const window = postStopCooldownWindowForProtocol(
          protocol,
          reconciliation.brokerState.reconciliation.reconciledAt,
        )
        return (
          isSideInPostStopCooldown(refreshedStoppedSides, symbol, side, window) ||
          (reentryGateActive &&
            isSideInPostStopCooldown(initialFacts.reconciliation.sessionStoppedSides, symbol, side, window))
        )
      })
    )
      return yield* operationalError({
        component: 'strategy',
        operation: 'current-decision',
        message: 'Selected symbol entered post-stop cooldown during Jev inference',
      })
    yield* Effect.fromResult(
      requireDecisionAuthority(reconciliation, input.policy, input.authorityGenerationHash, requiredAuthority),
    )
    if (pricingReconciliation !== undefined && pricingReconciliation.freshUntil === undefined)
      return yield* new JevAwaitingEvidence({
        message: 'Jev entry awaits reconciliation covering the execution quote lifetime',
        readiness: DecisionReadinessReason.InferenceUnavailable,
      })
    const pricingAt = yield* currentUtcInstant
    yield* Effect.fromResult(
      requireEntryTurnoverCapacity(input, { reconciliation, evaluatedAt: pricingAt }, requiredAuthority),
    )
    const sourceExpiresAt = protectedEntryExpiresAtMs(decision)
    const snapshotRangeEndMs = Date.parse(snapshot.manifest.rangeEndAt)
    const signalWindowRolledAt = (at: number) =>
      isPaperXenonV60OrNewerProtocol(protocol) &&
      decision.selectedSymbols.length > 0 &&
      jevSignalWindowEndMs(at, protocol) > snapshotRangeEndMs
    const brokerHeadroomExhaustedAt = (at: number) =>
      pricingReconciliation?.freshUntil !== undefined &&
      at + protocol.maximumQuoteAgeMs >= pricingReconciliation.freshUntil
    if (
      Date.parse(pricingAt) >= Math.min(sourceExpiresAt, admissionExpiresAt) ||
      brokerHeadroomExhaustedAt(Date.parse(pricingAt))
    )
      return yield* new JevAwaitingEvidence({
        message: 'Jev evidence or entry admission expired before fresh reconciliation and pricing completed',
        readiness:
          Date.parse(pricingAt) >= sourceExpiresAt &&
          Date.parse(pricingAt) < admissionExpiresAt &&
          !brokerHeadroomExhaustedAt(Date.parse(pricingAt))
            ? DecisionReadinessReason.InferenceExpired
            : DecisionReadinessReason.InferenceUnavailable,
      })
    if (signalWindowRolledAt(Date.parse(pricingAt)))
      return yield* new JevAwaitingEvidence({
        message:
          'Jev decision snapshot crossed into the next completed signal minute before execution pricing completed',
        readiness: DecisionReadinessReason.InferenceExpired,
      })
    if (reentryGateActive && decision.selectedSymbols.length > 0) {
      const initialHistory = yield* resolveReconciledReentry(
        initialFacts.reconciliation,
        entryCooldownSessionDate(input.cycle, initialCut),
        initialCut,
        protocol.executionModel,
      )
      if (
        reconciliation.brokerState.account.accountId !== portfolio.brokerState.account.accountId ||
        reconciliation.brokerState.reconciliation.reconciledAt < initialCut
      ) {
        return yield* operationalError({
          component: 'strategy',
          operation: 'current-decision',
          message: 'Pricing cannot replace the original session ledger with an earlier or foreign reconciliation',
        })
      }
      const history =
        reconciliation === initialFacts.reconciliation &&
        canReuseInitialReentryHistoryAtPricingCut(reconciliation, refreshedSessionDate, initialCut, pricingAt)
          ? initialHistory
          : yield* resolveReconciledReentry(reconciliation, refreshedSessionDate, pricingAt, protocol.executionModel)
      const sameReentryHistory = history === initialHistory
      const admittedTrips =
        decision.schemaVersion === 'bayn.jev-entry-target.v7' ? (decision.sessionClosedRoundTrips ?? []) : []
      const priorTrips = sameReentryHistory
        ? admittedTrips
        : [...admittedTrips, ...initialHistory.sessionClosedRoundTrips]
      const cuts = sameReentryHistory ? [history] : [initialHistory, history]
      for (const symbol of decision.selectedSymbols) {
        const plan = decision.exitPolicy.plans[symbol]
        if (plan === undefined)
          return yield* operationalError({
            component: 'strategy',
            operation: 'current-decision',
            message: `Cannot verify reentry side for ${symbol} without an exit plan`,
          })
        // A restored batch predates this reconciliation. The pricing cut may extend its ledger,
        // never discard an observed close and treat the symbol as a first entry.
        const lostClose = priorTrips.some(
          (trip) =>
            trip.symbol === symbol &&
            !history.sessionClosedRoundTrips.some(
              (close) => close.symbol === symbol && close.side === trip.side && close.closedAt === trip.closedAt,
            ),
        )
        if (lostClose)
          return yield* new JevAwaitingEvidence({
            message: `Xenon target ${symbol} lost a prior close during Jev inference`,
            readiness: DecisionReadinessReason.NoEligibleCandidate,
          })
        for (const cut of cuts) {
          const gate = evaluateResolvedSessionReentryGate({
            history: cut,
            symbol,
            side: isShortExitPlan(plan) ? 'SHORT' : 'LONG',
            evaluatedAt: pricingAt,
            allowEqualEvaluatedAt: true,
            policy: defaultSessionReentryPolicy,
          })
          if (!gate.admitted) {
            return yield* new JevAwaitingEvidence({
              message: `Xenon target ${symbol} blocked by same-session reentry gate: ${gate.reason ?? 'REJECTED'}`,
              readiness: DecisionReadinessReason.NoEligibleCandidate,
            })
          }
        }
      }
    }
    const pricingQuery =
      decision.selectedSymbols.length === 0
        ? undefined
        : yield* Effect.fromResult(
            jevPricingQuery(input.cycle, protocol, executionSession.calendar, pricingAt, decision.selectedSymbols),
          )
    const pricingSnapshot =
      pricingQuery === undefined
        ? snapshot
        : yield* loadIntradaySnapshot(marketData, pricingQuery).pipe(
            Effect.catch((cause) =>
              classifyIntradayEntrySnapshotFailure(
                cause,
                pricingAt,
                input.cycle.window.submissionCutoffAt,
                pricingQuery,
                input.cycle.identity.cycleId,
              ).pipe(Effect.flatMap(Effect.fail)),
            ),
          )
    const evaluatedAt = yield* currentUtcInstant
    if (
      Date.parse(evaluatedAt) >= Math.min(sourceExpiresAt, admissionExpiresAt) ||
      brokerHeadroomExhaustedAt(Date.parse(evaluatedAt))
    )
      return yield* new JevAwaitingEvidence({
        message: 'Jev evidence or entry admission expired before fresh reconciliation and pricing completed',
        readiness:
          Date.parse(evaluatedAt) >= sourceExpiresAt &&
          Date.parse(evaluatedAt) < admissionExpiresAt &&
          !brokerHeadroomExhaustedAt(Date.parse(evaluatedAt))
            ? DecisionReadinessReason.InferenceExpired
            : DecisionReadinessReason.InferenceUnavailable,
      })
    if (signalWindowRolledAt(Date.parse(evaluatedAt)))
      return yield* new JevAwaitingEvidence({
        message:
          'Jev decision snapshot crossed into the next completed signal minute before execution pricing completed',
        readiness: DecisionReadinessReason.InferenceExpired,
      })
    const selectedShortSymbols = decision.selectedSymbols.filter((symbol) => {
      const plan = decision.exitPolicy.plans[symbol]
      return plan !== undefined && isShortExitPlan(plan)
    })
    const initialCompiled =
      selectedShortSymbols.length > 0 && isJevProtocolV60OrNewer(protocol)
        ? {
            kind: 'deferred' as const,
            value: yield* Effect.fromResult(
              compileJevEntry(decision, snapshot, pricingSnapshot, { featureFlags, skipMarketDataBindings: true }),
            ),
          }
        : {
            kind: 'materialized' as const,
            value: yield* Effect.fromResult(compileJevEntry(decision, snapshot, pricingSnapshot, { featureFlags })),
          }
    const checkPricingQuoteHeadroom = (
      entryQuotes: NonNullable<CompiledObserveStrategyDecision['entryQuotes']>,
      atMs: number,
    ):
      | { readonly ok: true; readonly minRemainingQuoteTtlMs: number }
      | {
          readonly ok: false
          readonly symbol: string
          readonly remainingQuoteTtlMs: number
          readonly requiredHeadroomMs: number
        } => {
      let minRemainingQuoteTtlMs = Number.POSITIVE_INFINITY
      for (const [symbol, entryQuote] of Object.entries(entryQuotes)) {
        const remainingQuoteTtlMs = entryQuoteExpiresAtMillis(entryQuote) - atMs
        if (remainingQuoteTtlMs < minRemainingQuoteTtlMs) minRemainingQuoteTtlMs = remainingQuoteTtlMs
        const requiredHeadroomMs =
          entryQuote.maximumAgeMs <= MINIMUM_ENTRY_QUOTE_EXECUTION_HEADROOM_MS
            ? 1
            : MINIMUM_ENTRY_QUOTE_EXECUTION_HEADROOM_MS
        if (remainingQuoteTtlMs < requiredHeadroomMs) {
          return { ok: false, symbol, remainingQuoteTtlMs, requiredHeadroomMs }
        }
      }
      return { ok: true, minRemainingQuoteTtlMs }
    }
    const evaluatedAtMs = Date.parse(evaluatedAt)
    if (pricingQuery !== undefined) {
      const headroom = checkPricingQuoteHeadroom(initialCompiled.value.entryQuotes, evaluatedAtMs)
      if (!headroom.ok) {
        return yield* new JevAwaitingEvidence({
          message: `Jev target ${headroom.symbol} execution quote has insufficient remaining TTL headroom (${headroom.remainingQuoteTtlMs}ms < ${headroom.requiredHeadroomMs}ms)`,
          readiness: DecisionReadinessReason.SnapshotStale,
        })
      }
    }
    const maxShortEligibilityAgeMs = Math.min(15_000, input.policy.maxBrokerStateAgeMs, input.policy.maxMarketDataAgeMs)
    const shortEligibilityBySymbol = protectedEntryShortEligibility(decision)
    for (const symbol of selectedShortSymbols) {
      if (
        !equityShortIsEligible(
          shortEligibilityBySymbol[symbol],
          reconciliation.brokerState.account.accountId,
          symbol,
          evaluatedAt,
          maxShortEligibilityAgeMs,
        )
      ) {
        return yield* new JevAwaitingEvidence({
          message: `Jev short target ${symbol} eligibility expired before execution pricing completed`,
          readiness: DecisionReadinessReason.InferenceExpired,
        })
      }
    }
    let finalEvaluatedAt = evaluatedAt
    let compiled: CompiledObserveStrategyDecision
    if (initialCompiled.kind === 'deferred') {
      const regularCloseAt = regularEquitySessionCloseAt(
        executionSession.calendar,
        input.cycle.identity.executionSessionDate,
      )
      if (equityClockSession(evaluatedAt, regularCloseAt) !== 'regular') {
        return yield* new JevAwaitingEvidence({
          message: `Jev short target ${selectedShortSymbols.join(', ')} is outside the regular equity session`,
          readiness: DecisionReadinessReason.NoEligibleCandidate,
        })
      }
      const metadataCache = yield* ShortEligibilityMetadataCache
      const accountId = reconciliation.brokerState.account.accountId
      const metadataCheckMs = yield* Clock.currentTimeMillis
      const allShortMetadataCached =
        metadataCache !== undefined &&
        selectedShortSymbols.every((symbol) => metadataCache.getMetadataEligible(accountId, symbol, metadataCheckMs))
      if (allShortMetadataCached) {
        const materialized = yield* Effect.fromResult(
          materializeCompiledJevEntryBindings(initialCompiled.value, snapshot, pricingSnapshot),
        )
        compiled = {
          ...materialized,
          featureFlags,
          decisionSnapshotBars: snapshot.bars,
          signalDate: input.cycle.identity.executionSessionDate,
        }
        finalEvaluatedAt = evaluatedAt
      } else {
        const freshShortEligibility = yield* readEquityShortEligibility(selectedShortSymbols, {
          bypassCache: true,
        }).pipe(
          Effect.mapError((error): JevAwaitingEvidence | OperationalError =>
            error instanceof BrokerReadError && error.retryNotBefore !== undefined
              ? new JevAwaitingEvidence({
                  message: `Jev short target ${selectedShortSymbols.join(', ')} eligibility confirmation is rate-limited`,
                  readiness: DecisionReadinessReason.DecisionPending,
                  availableAt: error.retryNotBefore,
                })
              : operationalError({
                  component: 'strategy',
                  operation: 'current-decision',
                  message: `Jev short target ${selectedShortSymbols.join(', ')} eligibility confirmation failed`,
                  cause: error,
                }),
          ),
        )
        const confirmedAt = yield* currentUtcInstant
        const confirmedAtMs = Date.parse(confirmedAt)
        if (metadataCache !== undefined) {
          metadataCache.record(accountId, freshShortEligibility, confirmedAtMs)
        }
        if (equityClockSession(confirmedAt, regularCloseAt) !== 'regular') {
          return yield* new JevAwaitingEvidence({
            message: `Jev short target ${selectedShortSymbols.join(', ')} crossed regular equity session close before commit`,
            readiness: DecisionReadinessReason.NoEligibleCandidate,
          })
        }
        if (
          confirmedAtMs >= Math.min(sourceExpiresAt, admissionExpiresAt) ||
          brokerHeadroomExhaustedAt(confirmedAtMs)
        ) {
          return yield* new JevAwaitingEvidence({
            message: 'Jev evidence or entry admission expired before live short eligibility confirmation completed',
            readiness:
              confirmedAtMs >= sourceExpiresAt &&
              confirmedAtMs < admissionExpiresAt &&
              !brokerHeadroomExhaustedAt(confirmedAtMs)
                ? DecisionReadinessReason.InferenceExpired
                : DecisionReadinessReason.InferenceUnavailable,
          })
        }
        if (signalWindowRolledAt(confirmedAtMs)) {
          return yield* new JevAwaitingEvidence({
            message:
              'Jev decision snapshot crossed into the next completed signal minute before live short eligibility confirmation completed',
            readiness: DecisionReadinessReason.InferenceExpired,
          })
        }
        for (const symbol of selectedShortSymbols) {
          if (
            !equityShortIsEligible(
              shortEligibilityBySymbol[symbol],
              accountId,
              symbol,
              confirmedAt,
              maxShortEligibilityAgeMs,
            )
          ) {
            return yield* new JevAwaitingEvidence({
              message: `Jev short target ${symbol} eligibility expired before live confirmation completed`,
              readiness: DecisionReadinessReason.InferenceExpired,
            })
          }
          if (
            !equityShortIsEligible(
              freshShortEligibility[symbol],
              accountId,
              symbol,
              confirmedAt,
              maxShortEligibilityAgeMs,
            )
          ) {
            metadataCache?.invalidateSymbol(accountId, symbol)
            return yield* new JevAwaitingEvidence({
              message: `Jev short target ${symbol} lost broker short eligibility before decision commit`,
              readiness: DecisionReadinessReason.NoEligibleCandidate,
            })
          }
        }
        let postConfirmAt = confirmedAt
        let survivingCompiled = initialCompiled.value
        let survivingPricingSnapshot = pricingSnapshot
        if (pricingQuery !== undefined) {
          const postConfirmHeadroom = checkPricingQuoteHeadroom(survivingCompiled.entryQuotes, confirmedAtMs)
          // Live uncached broker short-eligibility HTTP confirmation can burn 1-4s of the 10s
          // quote TTL; refresh the in-memory streaming pricing cut once broker HTTP finishes so
          // the submitted order keeps fresh quote TTL headroom and fails closed if quotes drifted.
          const shouldRefreshPricingSnapshot =
            confirmedAtMs > evaluatedAtMs &&
            (!postConfirmHeadroom.ok ||
              confirmedAtMs - evaluatedAtMs >= 250 ||
              postConfirmHeadroom.minRemainingQuoteTtlMs < Math.min(protocol.maximumQuoteAgeMs, 6_000))
          if (shouldRefreshPricingSnapshot) {
            const refreshedPricingQuery = yield* Effect.fromResult(
              jevPricingQuery(input.cycle, protocol, executionSession.calendar, confirmedAt, decision.selectedSymbols),
            )
            const refreshedPricingSnapshot = yield* loadIntradaySnapshot(marketData, refreshedPricingQuery).pipe(
              Effect.catch((cause) =>
                classifyIntradayEntrySnapshotFailure(
                  cause,
                  confirmedAt,
                  input.cycle.window.submissionCutoffAt,
                  refreshedPricingQuery,
                  input.cycle.identity.cycleId,
                ).pipe(Effect.flatMap(Effect.fail)),
              ),
            )
            const refreshedAt = yield* currentUtcInstant
            const refreshedAtMs = Date.parse(refreshedAt)
            if (equityClockSession(refreshedAt, regularCloseAt) !== 'regular') {
              return yield* new JevAwaitingEvidence({
                message: `Jev short target ${selectedShortSymbols.join(', ')} crossed regular equity session close before commit`,
                readiness: DecisionReadinessReason.NoEligibleCandidate,
              })
            }
            if (
              refreshedAtMs >= Math.min(sourceExpiresAt, admissionExpiresAt) ||
              brokerHeadroomExhaustedAt(refreshedAtMs)
            ) {
              return yield* new JevAwaitingEvidence({
                message: 'Jev evidence or entry admission expired before live short eligibility confirmation completed',
                readiness:
                  refreshedAtMs >= sourceExpiresAt &&
                  refreshedAtMs < admissionExpiresAt &&
                  !brokerHeadroomExhaustedAt(refreshedAtMs)
                    ? DecisionReadinessReason.InferenceExpired
                    : DecisionReadinessReason.InferenceUnavailable,
              })
            }
            if (signalWindowRolledAt(refreshedAtMs)) {
              return yield* new JevAwaitingEvidence({
                message:
                  'Jev decision snapshot crossed into the next completed signal minute before live short eligibility confirmation completed',
                readiness: DecisionReadinessReason.InferenceExpired,
              })
            }
            survivingCompiled = yield* Effect.fromResult(
              compileJevEntry(decision, snapshot, refreshedPricingSnapshot, {
                featureFlags,
                skipMarketDataBindings: true,
              }),
            )
            survivingPricingSnapshot = refreshedPricingSnapshot
            const refreshedHeadroom = checkPricingQuoteHeadroom(survivingCompiled.entryQuotes, refreshedAtMs)
            if (!refreshedHeadroom.ok) {
              return yield* new JevAwaitingEvidence({
                message: `Jev target ${refreshedHeadroom.symbol} execution quote has insufficient remaining TTL headroom (${refreshedHeadroom.remainingQuoteTtlMs}ms < ${refreshedHeadroom.requiredHeadroomMs}ms)`,
                readiness: DecisionReadinessReason.SnapshotStale,
              })
            }
            for (const symbol of selectedShortSymbols) {
              if (
                !equityShortIsEligible(
                  shortEligibilityBySymbol[symbol],
                  accountId,
                  symbol,
                  refreshedAt,
                  maxShortEligibilityAgeMs,
                )
              ) {
                return yield* new JevAwaitingEvidence({
                  message: `Jev short target ${symbol} eligibility expired before live confirmation completed`,
                  readiness: DecisionReadinessReason.InferenceExpired,
                })
              }
              if (
                !equityShortIsEligible(
                  freshShortEligibility[symbol],
                  accountId,
                  symbol,
                  refreshedAt,
                  maxShortEligibilityAgeMs,
                )
              ) {
                metadataCache?.invalidateSymbol(accountId, symbol)
                return yield* new JevAwaitingEvidence({
                  message: `Jev short target ${symbol} lost broker short eligibility before decision commit`,
                  readiness: DecisionReadinessReason.NoEligibleCandidate,
                })
              }
            }
            postConfirmAt = refreshedAt
          } else if (!postConfirmHeadroom.ok) {
            return yield* new JevAwaitingEvidence({
              message: `Jev target ${postConfirmHeadroom.symbol} execution quote has insufficient remaining TTL headroom (${postConfirmHeadroom.remainingQuoteTtlMs}ms < ${postConfirmHeadroom.requiredHeadroomMs}ms)`,
              readiness: DecisionReadinessReason.SnapshotStale,
            })
          }
        }
        const materialized = yield* Effect.fromResult(
          materializeCompiledJevEntryBindings(survivingCompiled, snapshot, survivingPricingSnapshot),
        )
        compiled = {
          ...materialized,
          featureFlags,
          decisionSnapshotBars: snapshot.bars,
          signalDate: input.cycle.identity.executionSessionDate,
        }
        finalEvaluatedAt = postConfirmAt
      }
    } else {
      if (selectedShortSymbols.length > 0) {
        const regularCloseAt = regularEquitySessionCloseAt(
          executionSession.calendar,
          input.cycle.identity.executionSessionDate,
        )
        if (equityClockSession(evaluatedAt, regularCloseAt) !== 'regular') {
          return yield* new JevAwaitingEvidence({
            message: `Jev short target ${selectedShortSymbols.join(', ')} is outside the regular equity session`,
            readiness: DecisionReadinessReason.NoEligibleCandidate,
          })
        }
      }
      compiled = {
        ...initialCompiled.value,
        featureFlags,
        decisionSnapshotBars: snapshot.bars,
        signalDate: input.cycle.identity.executionSessionDate,
      }
    }
    return {
      compiled,
      facts: { ...initialFacts, reconciliation, evaluatedAt: finalEvaluatedAt },
    }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof JevAwaitingFreshWindow
        ? (() => {
            const protocol = Result.isSuccess(protocolResult) ? protocolResult.success : undefined
            const availableAtMs = Date.parse(cause.availableAt)
            const evaluatedAtMs = Date.parse(initialFacts.evaluatedAt)
            const availableAt =
              protocol !== undefined &&
              isXenonProtocol(protocol) &&
              availableAtMs + protocol.inferenceValidityMs > admissionExpiresAt &&
              admissionExpiresAt > evaluatedAtMs
                ? utcInstantFromEpochMillis(admissionExpiresAt)
                : cause.availableAt
            return new ObserveDecisionAwaitingSignal({
              message: cause.message,
              observedAt: initialFacts.evaluatedAt,
              submissionCutoffAt: input.cycle.window.submissionCutoffAt,
              readiness: {
                reason: DecisionReadinessReason.SignalWindowObserved,
                message: cause.message,
                availableAt,
              },
            })
          })()
        : cause instanceof JevAwaitingEvidence
          ? new ObserveDecisionAwaitingSignal({
              message: cause.message,
              ...(cause.entryAbstention === undefined ? {} : { entryAbstention: cause.entryAbstention }),
              ...(cause.awaitingDurableInferenceResult === undefined
                ? {}
                : { awaitingDurableInferenceResult: cause.awaitingDurableInferenceResult }),
              observedAt: initialFacts.evaluatedAt,
              submissionCutoffAt: input.cycle.window.submissionCutoffAt,
              readiness: {
                reason: cause.readiness,
                message: cause.message,
                ...(cause.availableAt === undefined ? {} : { availableAt: cause.availableAt }),
              },
            })
          : cause instanceof OperationalError ||
              cause instanceof ObserveDecisionAwaitingSignal ||
              cause._tag === 'ObserveDecisionCompositionFailure'
            ? cause
            : operationalError({
                component: 'strategy',
                operation: 'current-decision',
                message: 'Native Jev decision could not be constructed',
                cause,
              }),
    ),
  )
}
