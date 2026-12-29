import { isJevProtocolV59, isXenonProtocol } from '../jev/protocol-features'
import { isXenonDecisionOrGraceMinute } from '../jev/xenon-signals'
import { loadXenonHistory } from '../market-data/intraday/xenon-history'
import { isPureEtfPolicy } from '../strategy/intraday-alpha/policy'
import { Effect, Option, Schema } from 'effect'

import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import type { AutonomousCycle } from '../cycle/model'
import { operationalError, type OperationalError } from '../errors'
import type { Fill } from '../execution/contracts'
import type { ExecutionSessionBinding } from '../execution-session'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { readBaynFeatureFlagsSnapshot } from '../feature-flags/service'
import type { SessionClosedRoundTrip, SessionReentryError } from '../jev/session-reentry-policy'
import { JevBatchPlanVersion } from '../jev/batch'
import { jevFirstSignalDueMs, jevSignalDueAtMs, jevSignalIntervalMs } from '../jev/observation-query'
import type { JevContractError } from '../jev/contract'
import { prepareJevDecisionEvidence, prepareRestoredJevDecisionEvidence } from '../jev/decision'
import {
  candidateJevProtocolV52Document,
  candidateJevProtocolV53Document,
  candidateJevProtocolV57Document,
  candidateJevProtocolV56Document,
  candidateJevProtocolV55Document,
  candidateJevProtocolV54Document,
  defaultJevProtocolDocument,
} from '../jev/protocol'
import { JevAwaitingEvidence, evaluateJevObservationFromSnapshot, type JevEntryEligibilityLoader } from '../jev/runtime'
import { JevAvailabilityReason, jevAvailabilityMessage } from '../jev/evidence'
import { jevStalePricingSymbols } from '../jev/trading-signals'
import type { IntradayMarketDataService, IntradaySnapshotQuery } from '../market-data/intraday/model'
import type { IntradayAlphaTrailingBaseline } from '../market-data/intraday/trailing-baseline'
import type { StrategyMarketSnapshot, VerifiedStrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isIntradayAlphaRuntime, isRepeatedMomentumRuntime, type StrategyRuntime } from '../strategy'
import { evaluateIntradayAlphaFromSnapshot, makeIntradayAlphaEntryQuery } from '../strategy/intraday-alpha/runtime'
import type { ProtectedEntryTarget } from '../strategy/runtime-decision'
import type { ObserveDecisionAwaitingSignal } from './decision-builder'
import type { CandidateObservationStore } from './candidate-observation'
import { NativeAlphaBaselinePreparation } from './alpha-baseline-preparation'
import { readEquityShortEligibility } from '../execution/equity-short'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { BrokerRead } from '../broker/alpaca/model'
import { equityClockSession } from '../equity-hours'
import { isContinuousMarket, regularEquitySessionCloseAt, regularEquitySessions } from '../market-hours'
import { withObservedStage } from '../telemetry'

export interface EntryObservationContext {
  readonly strategy: StrategyRuntime
  readonly query: IntradaySnapshotQuery
  readonly observation: Parameters<typeof evaluateJevObservationFromSnapshot>[0]
  readonly calendar: ExecutionSessionBinding['calendar']
  readonly sessionDate: AutonomousCycle['identity']['executionSessionDate']
  readonly observedAt: string
  readonly admissionExpiresAt: number
  readonly featureFlags?: BaynFeatureFlags
  readonly sessionClosedRoundTrips?: readonly SessionClosedRoundTrip[]
  readonly sessionClosedRoundTripsError?: SessionReentryError
  readonly sessionFills?: readonly Fill[]
  readonly hasEntryFeature?: NonNullable<IntradayMarketDataService['hasEntryFeature']>
  readonly loadSnapshot: (
    query: IntradaySnapshotQuery,
  ) => Effect.Effect<
    VerifiedStrategyMarketSnapshot,
    OperationalError | ObserveDecisionAwaitingSignal,
    CandidateObservationStore
  >
}

type Evaluation = ReturnType<
  typeof evaluateJevObservationFromSnapshot<OperationalError | ObserveDecisionAwaitingSignal, CandidateObservationStore>
>

export type EntryObservation = (
  context: EntryObservationContext,
) => Effect.Effect<
  { readonly snapshot: StrategyMarketSnapshot; readonly decision: ProtectedEntryTarget },
  Effect.Error<Evaluation> | Schema.SchemaError | JevContractError,
  Effect.Services<Evaluation> | BrokerRead
>

const observeEntryEligibility = (symbols: readonly string[]) =>
  readEquityShortEligibility(symbols).pipe(
    Effect.mapError((cause) => {
      if (
        cause instanceof BrokerReadError &&
        cause.kind === BrokerReadErrorKind.RateLimited &&
        cause.retryNotBefore !== undefined
      )
        return new JevAwaitingEvidence({
          message: 'Broker entry eligibility is waiting for its quota reset',
          readiness: DecisionReadinessReason.DecisionPending,
          availableAt: cause.retryNotBefore,
        })
      return operationalError({
        component: 'strategy',
        operation: 'current-decision',
        message: 'Native entry broker eligibility could not be observed',
        cause,
      })
    }),
  )

export const observeChartEntry = (
  context: EntryObservationContext,
  version: JevBatchPlanVersion.V8 | JevBatchPlanVersion.Ablation,
  loadEligibility?: JevEntryEligibilityLoader<
    OperationalError | ObserveDecisionAwaitingSignal | JevAwaitingEvidence,
    BrokerRead | CandidateObservationStore
  >,
) =>
  Effect.gen(function* () {
    const strategy = context.strategy
    if (isRepeatedMomentumRuntime(strategy) || isIntradayAlphaRuntime(strategy))
      return yield* operationalError({
        component: 'strategy',
        operation: 'current-decision',
        message: 'Chart entry requires a chart strategy',
      })
    const featureFlags = context.featureFlags ?? (yield* readBaynFeatureFlagsSnapshot)
    const evaluated = yield* evaluateJevObservationFromSnapshot<
      OperationalError | ObserveDecisionAwaitingSignal | JevAwaitingEvidence,
      CandidateObservationStore | BrokerRead
    >(
      isXenonProtocol(context.observation.protocol)
        ? { ...context.observation, xenonHistory: yield* loadXenonHistory(context.sessionDate) }
        : context.observation,
      context.query.rangeEndAt,
      context.loadSnapshot(context.query),
      version,
      {
        admissionDeadlineAt: context.admissionExpiresAt,
        sessionContext: { calendar: context.calendar, sessionDate: context.sessionDate },
        featureFlags,
        ...(context.sessionClosedRoundTrips === undefined
          ? {}
          : { sessionClosedRoundTrips: context.sessionClosedRoundTrips }),
        ...(context.sessionClosedRoundTripsError === undefined
          ? {}
          : { sessionClosedRoundTripsError: context.sessionClosedRoundTripsError }),
        ...(context.sessionFills === undefined ? {} : { sessionFills: context.sessionFills }),
      },
      loadEligibility,
    ).pipe(
      Effect.catchTag('JevAwaitingEvidence', (cause) =>
        Effect.gen(function* () {
          if (
            cause.readiness === DecisionReadinessReason.InferenceUnavailable &&
            cause.availableAt === undefined &&
            cause.message === jevAvailabilityMessage(JevAvailabilityReason.InferenceFailed)
          ) {
            const nowMs = Date.parse(yield* currentUtcInstant)
            const nextWindowDueMs = jevSignalDueAtMs(
              Date.parse(context.query.rangeEndAt) + jevSignalIntervalMs,
              context.observation.protocol,
            )
            const availableAt = nextWindowDueMs > nowMs ? utcInstantFromEpochMillis(nextWindowDueMs) : undefined
            yield* Effect.logWarning('Jev entry batch failed; deferring market wakes until next signal window').pipe(
              Effect.annotateLogs({
                cycleId: context.observation.cycleId,
                rangeEndAt: context.query.rangeEndAt,
                admissionExpiresAt: utcInstantFromEpochMillis(context.admissionExpiresAt),
                ...(availableAt === undefined ? {} : { availableAt }),
              }),
            )
            return yield* new JevAwaitingEvidence({
              message: cause.message,
              readiness: cause.readiness,
              ...(cause.entryAbstention === undefined ? {} : { entryAbstention: cause.entryAbstention }),
              ...(availableAt === undefined ? {} : { availableAt }),
            })
          }
          return yield* cause
        }),
      ),
    )
    const { preparation } = evaluated
    const decision = yield* Effect.gen(function* () {
      const evidence = yield* Effect.fromResult(
        preparation === undefined
          ? prepareRestoredJevDecisionEvidence(evaluated.evidence)
          : prepareJevDecisionEvidence(preparation, evaluated.evidence.batchResult, evaluated.evidence.decidedAt),
      )
      if (Date.parse(evidence.decidedAt) >= context.admissionExpiresAt)
        return yield* new JevAwaitingEvidence({
          message: 'Entry admission expired before its decision evidence completed',
          readiness: DecisionReadinessReason.NoEligibleCandidate,
        })
      return yield* Effect.fromResult(
        strategy.definition.decide({
          market: evidence,
          featureFlags,
          ...(context.sessionClosedRoundTrips === undefined
            ? {}
            : { sessionClosedRoundTrips: context.sessionClosedRoundTrips }),
          ...(context.sessionClosedRoundTripsError === undefined
            ? {}
            : { sessionClosedRoundTripsError: context.sessionClosedRoundTripsError }),
          ...(context.sessionFills === undefined ? {} : { sessionFills: context.sessionFills }),
        }),
      )
    }).pipe(
      withObservedStage('bayn.jev.entry-selection', { operation: preparation === undefined ? 'replay' : 'retained' }),
    )
    return { snapshot: evaluated.snapshot, decision }
  })

/** Live and research alpha share fresh broker eligibility and the subsequent source observation cut. */
export const observeNativeAlphaEntry = (
  context: EntryObservationContext,
  loadTrailingBaseline?: (
    query: IntradaySnapshotQuery,
  ) => Effect.Effect<IntradayAlphaTrailingBaseline, OperationalError | JevAwaitingEvidence>,
): ReturnType<EntryObservation> => {
  if (isIntradayAlphaRuntime(context.strategy)) {
    const policy = context.strategy.definition.parameters
    return Effect.fromResult(
      makeIntradayAlphaEntryQuery({
        policy,
        calendar: context.calendar,
        sessionDate: context.sessionDate,
        observedAtMs: Date.parse(context.observedAt),
      }),
    ).pipe(
      Effect.flatMap((query) =>
        evaluateIntradayAlphaFromSnapshot({
          observation: context.observation,
          rangeEndAt: query.rangeEndAt,
          loadSnapshot: currentUtcInstant.pipe(
            Effect.flatMap((observedAt) => context.loadSnapshot({ ...query, observedAt })),
          ),
          ...(equityClockSession(
            context.observedAt,
            regularEquitySessionCloseAt(context.calendar, context.sessionDate),
          ) === 'regular'
            ? {
                loadEligibility: observeEntryEligibility(query.candidateSymbols ?? []),
              }
            : {}),
          policy,
          admissionExpiresAt: context.admissionExpiresAt,
          ...(loadTrailingBaseline === undefined ? {} : { loadTrailingBaseline: loadTrailingBaseline(query) }),
        }),
      ),
    )
  }
  return Effect.fail(
    operationalError({
      component: 'strategy',
      operation: 'current-decision',
      message: 'Native alpha observation requires its explicit alpha runtime',
    }),
  )
}

/**
 * Mirrors the exact completed-minute gate in `xenonOrders` (src/jev/xenon-signals.ts):
 * v58 Xenon can only emit entries on completed minutes 1 (09:32 ET), 29 (10:00 ET),
 * and `p2MidEntryMinute` (180 = 12:31 ET) when the session has enough time before flatten.
 * Session v59 also admits rolling checkpoints with two minutes of grace. Fails safe to `true`
 * for non-Xenon protocols or whenever the completed minute cannot be verified against the regular session.
 */
export const isXenonEntryEligibilityRequired = (
  context: Pick<EntryObservationContext, 'calendar' | 'sessionDate' | 'query' | 'observation'>,
): boolean => {
  if (!isXenonProtocol(context.observation.protocol)) return true
  if (isContinuousMarket(context.calendar)) return true
  const session = regularEquitySessions(context.calendar).find((day) => day.date === context.sessionDate)
  if (session === undefined || session.openAt !== context.query.rangeStartAt) return true
  const open = Date.parse(session.openAt)
  const totalMinutes = (Date.parse(session.closeAt) - open) / 60_000
  const minute = (Date.parse(context.query.rangeEndAt) - open) / 60_000 - 1
  if (!Number.isInteger(minute) || minute < 0 || minute >= totalMinutes) return true
  const graceMinutes = isJevProtocolV59(context.observation.protocol) ? 2 : 0
  return isXenonDecisionOrGraceMinute(minute, graceMinutes, context.observation.protocol, totalMinutes)
}

const chartEntryEligibility = (context: EntryObservationContext) =>
  Effect.gen(function* () {
    const candidateSymbols = context.query.candidateSymbols ?? []
    if (context.hasEntryFeature !== undefined && candidateSymbols.length > 0) {
      const observedAt = yield* currentUtcInstant
      const available = yield* context.hasEntryFeature({ ...context.query, observedAt })
      // A second cut is needed only if a feature arrived after this negative check.
      if (!available) {
        const preflight = yield* context.loadSnapshot({ ...context.query, observedAt: yield* currentUtcInstant })
        const staleSymbols = jevStalePricingSymbols(preflight)
        if (staleSymbols.length > 0)
          return yield* new JevAwaitingEvidence({
            message: `Jev is waiting for fresh signal pricing for ${staleSymbols.join(', ')}`,
            readiness: DecisionReadinessReason.SnapshotStale,
          })
      }
    }
    return yield* observeEntryEligibility(candidateSymbols)
  })

export const observeNativeEntry: EntryObservation = (context) => {
  if (isIntradayAlphaRuntime(context.strategy)) {
    const policy = context.strategy.definition.parameters
    return Effect.gen(function* () {
      const preparation = yield* Effect.serviceOption(NativeAlphaBaselinePreparation)
      if (Option.isNone(preparation))
        return yield* operationalError({
          component: 'market-data',
          operation: 'alpha-baseline-preparation',
          message: 'Native alpha requires its durable prospective baseline preparation',
        })
      // Preparation commits on the existing preopen wake even when the subsequent entry query is still warming up.
      const recorded = yield* preparation.value
        .prepare(
          {
            cycleId: context.observation.cycleId,
            authorityGenerationHash: context.observation.authorityGenerationHash,
            accountId: context.observation.portfolio.brokerState.account.accountId,
            sessionDate: context.sessionDate,
            calendar: context.calendar,
            policy,
          },
          isPureEtfPolicy(policy) ? (yield* BrokerRead).marketCalendar : undefined,
        )
        .pipe(
          Effect.catchTag('TrailingBaselinePendingCoverage', (pending) =>
            Effect.fail(
              new JevAwaitingEvidence({
                message: pending.message,
                readiness: DecisionReadinessReason.LookbackWarmup,
                availableAt: utcInstantFromEpochMillis(
                  jevFirstSignalDueMs(Date.parse(pending.regularOpenAt), policy.sharedProtocol),
                ),
              }),
            ),
          ),
        )
      const query = yield* Effect.fromResult(
        makeIntradayAlphaEntryQuery({
          policy,
          calendar: context.calendar,
          sessionDate: context.sessionDate,
          observedAtMs: Date.parse(context.observedAt),
        }),
      )
      if (Date.parse(recorded.recordedAt) > Date.parse(context.observedAt))
        return yield* new JevAwaitingEvidence({
          message: 'Native alpha baseline preparation committed after this original admission cut',
          readiness: DecisionReadinessReason.SnapshotUnavailable,
          availableAt: utcInstantFromEpochMillis(
            jevSignalDueAtMs(Date.parse(query.rangeEndAt) + jevSignalIntervalMs, policy.sharedProtocol),
          ),
        })
      return yield* observeNativeAlphaEntry(context, () =>
        Effect.succeed(recorded.payload.acquisition.trailingBaseline),
      )
    })
  }
  return isXenonProtocol(context.strategy.definition.parameters) ||
    context.strategy.definition.parameters.schemaVersion === candidateJevProtocolV57Document.schemaVersion ||
    context.strategy.definition.parameters.schemaVersion === candidateJevProtocolV56Document.schemaVersion ||
    context.strategy.definition.parameters.schemaVersion === candidateJevProtocolV55Document.schemaVersion ||
    context.strategy.definition.parameters.schemaVersion === candidateJevProtocolV54Document.schemaVersion ||
    context.strategy.definition.parameters.schemaVersion === candidateJevProtocolV53Document.schemaVersion ||
    context.strategy.definition.parameters.schemaVersion === candidateJevProtocolV52Document.schemaVersion ||
    context.strategy.definition.parameters.schemaVersion === defaultJevProtocolDocument.schemaVersion
    ? observeChartEntry(
        {
          ...context,
          loadSnapshot: (query) =>
            currentUtcInstant.pipe(Effect.flatMap((observedAt) => context.loadSnapshot({ ...query, observedAt }))),
        },
        JevBatchPlanVersion.V8,
        context.query.feed === 'iex' &&
          equityClockSession(context.observedAt, regularEquitySessionCloseAt(context.calendar, context.sessionDate)) ===
            'regular' &&
          isXenonEntryEligibilityRequired(context)
          ? isXenonProtocol(context.strategy.definition.parameters)
            ? (symbols: readonly string[]) => observeEntryEligibility(symbols)
            : chartEntryEligibility(context)
          : undefined,
      )
    : Effect.fail(
        operationalError({
          component: 'strategy',
          operation: 'current-decision',
          message: 'Native entry requires the source-controlled Jev protocol',
        }),
      )
}
