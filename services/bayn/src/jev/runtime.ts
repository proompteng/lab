import {
  executionRiskParityMode,
  intradayRegimePolicyForProtocol,
  jevEquityEntryCutoffMs,
  shortLiquidityGatePolicyForProtocol,
  tradeAnchoredEntryPolicyForProtocol,
} from './v47-equity-policy'
import {
  hasCompositeEntryProtocol,
  isJevProtocolV52OrNewer,
  isJevProtocolV56OrNewer,
  isJevProtocolV58,
  isJevProtocolV59,
  isXenonProtocol,
  usesTimedAlphaFilter,
  usesXenonExecutionParityV2,
  usesXenonJevSystemOneFilter,
} from './protocol-features'
import { isSideInPostStopCooldown, postStopCooldownWindowForProtocol } from './session-stop-cooldown'
import { originatingXenonDecisionMinute, xenonEntryOrdersWithFeatures } from './xenon-signals'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { defaultXenonFrozenRankingInputs, defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import { xenonEntryWindow } from './xenon-window'
import { evaluateShortLiquidityGateV2, isStaleShortLiquidityRejection } from './short-liquidity-gate'
import { quantityFromNumber } from '../quantity'
import { isIntradayAlphaTarget } from '../strategy/runtime-decision'
import type { ProtectedEntryTarget } from '../strategy/runtime-decision'
import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { defaultMinimumShortBidDepthCoverageBps } from './alpha-gates'
import { jevProfitTargetCrossed } from './profit-target'
import {
  evaluateFundedBuySizing,
  evaluateFundedSellSizing,
  maximumFundedBuyQuantities,
  maximumFundedSellQuantities,
} from './entry-sizing'
import { entryPlanPriceMicros, isShortExitPlan } from '../strategy/funded-exit-plan'
import { defaultEntrySizingMode, type EntrySizingMode, type RiskParitySizingDecision } from './risk-parity-sizing'
import {
  evaluateTradeAnchoredEntryPrice,
  TradeAnchoredEntryRejectionReason,
  TradeAnchoredEntrySide,
  isTradeAnchoredEntryPolicyV2,
  type Trailing5sTradeBucket,
  type TradeAnchoredEntryDecision,
} from './trade-anchored-entry'
import { prior1mBarVolumeWholeShares, trailing5sTradeBucketForSymbol } from './trading-signals'
import {
  evaluateJevEntryEvidenceDrift,
  isXenonMiddayContinuationPlan,
  JEV_ENTRY_EVIDENCE_SHADOW_COMPARISON_SCHEMA_VERSION,
  latestFreshTradeMicros,
  verifyJevEntryEvidenceShadowCandidate,
  type JevEntryEvidenceDriftEvaluation,
  type JevEntryEvidenceDriftFailureKind,
  type JevEntryEvidenceShadowCandidate,
} from './entry-invalidation'
import { jevMaximumEntryAskMicros } from './entry-economics'
import { jevMarketForSymbol } from './markets'
import { instrumentMarket, MarketKind } from '../instruments'
import { jevMarketForCycle, jevCycleCandidates } from './markets'
import { isContinuousMarket, regularEquitySessions, type MarketHours } from '../market-hours'
import {
  jevFirstSignalDueMs,
  jevSignalDueAtMs,
  jevSignalIntervalMs,
  jevSignalWindowEndMs,
  makeJevEntryQuery,
} from './observation-query'
import { Clock, Data, Duration, Effect, Option, Result } from 'effect'

import { OrderSide, OrderStatus, OrderType } from '../execution/contracts'
import { BrokerEnvironment } from '../broker/identity'
import { defaultBaynFeatureFlags, type BaynFeatureFlags } from '../feature-flags/catalog'
import { readBaynFeatureFlagsSnapshot } from '../feature-flags/service'
import type { AutonomousCycle } from '../cycle/model'
import {
  DecisionReadinessReason,
  snapshotReadiness,
  type CycleWaitingDetails,
  type DecisionReadiness,
} from '../cycle/runner/readiness'
import {
  IntradaySnapshotPurpose,
  sameIntradaySource,
  type IntradaySnapshotQuery,
  type IntradayMarketDataService,
} from '../market-data/intraday/model'
import { isIntradaySnapshotPending } from '../market-data/intraday/pending'
import { compareIntradayInstants } from '../market-data/intraday/time'
import type { ReconciledBrokerState } from '../reconciliation/broker-model'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import {
  CandidateObservationStore,
  candidateObservationLog,
  type XenonWindowFill,
} from '../observe-composition/candidate-observation'
import { makeOwnedJevObservation } from './observation'
import { JevObservationCheck } from './observation-diagnostics'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import { JevInferenceWorkStore } from './inference-work'
import {
  adverseQuotePrices,
  executionMarketDataBinding,
  loadIntradaySnapshot,
} from '../observe-composition/intraday-market-data'
import type { EntryQuoteFreshness } from '../risk'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { withObservedStage } from '../telemetry'
import {
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  JevEntryExclusion,
  JevSourceExclusion,
  decodeJevBatchPlan,
  decodeJevBatchResult,
  usableEntryBatchInferences,
  usablePreparedJevBatchInferences,
} from './batch'
import {
  evaluateJevBatch,
  JevBatchStore,
  recoverPendingJevBatches,
  retainedJevBatchPreparation,
  type JevBatchEvaluationOptions,
} from './batch-evaluation'
import { JevContractError } from './contract'
import { JevAvailabilityReason, jevAvailabilityMessage } from './evidence'
import { jevEntryQuoteMaximumAgeMs, jevPlanningTargetWeights } from './decision'
import {
  decideJevExit,
  evaluateXenonWinnerHoldFromSnapshot,
  isXenonPaperFlagEligibleProtocol,
  jevBasketExitReason,
  xenonExitCheckpoint,
  xenonMatureGivebackCrossed,
  xenonWinnerHoldWindow,
  jevBrokerEvidenceFreshUntilMs,
  jevMaximumHoldSchedule,
  jevProtectiveQuoteIsFresh,
  jevProtectiveStopCrossed,
  JevExitReason,
  resolveEffectiveExitFeatureFlags,
  type BaynExitFeatureFlags,
  type JevExitEvidence,
  type JevExitTarget,
  type XenonWinnerHoldExtensionEvidence,
} from './exit'
import { isXenonDirectionalWinnerHoldTag, xenonMatureGivebackPolicy } from './exit-economics'
import { JevPositionStore, JevPurpose, jevManagedExitPlan } from './portfolio'
import { jevProtectiveQuoteDiagnostics } from './quote-diagnostics'
import { decideJevPositionHold, type JevPositionHold } from './hold'
import { hasPostStopCooldownProtocol, hasShortBidDepthGateProtocol, type JevProtocol } from './protocol'
import { jevEntryQuoteExclusion, jevStalePricingSymbols, prepareJevTradingSignalBatch } from './trading-signals'

export class JevAwaitingEvidence extends Data.TaggedError('JevAwaitingEvidence')<{
  readonly message: string
  readonly availableAt?: string
  readonly readiness: Exclude<DecisionReadinessReason, DecisionReadinessReason.ExecutionRiskExpired>
  readonly entryAbstention?: ProtectedEntryTarget
}> {}

export class JevAwaitingFreshWindow extends Data.TaggedError('JevAwaitingFreshWindow')<{
  readonly message: string
  readonly availableAt: string
}> {}

const outsideEquitySession = (cycle: Pick<AutonomousCycle, 'window'>, calendar: MarketHours) =>
  isContinuousMarket(calendar) || jevMarketForCycle(cycle).market !== MarketKind.Equity

export const jevObservationQuery = (
  cycle: Pick<AutonomousCycle, 'identity' | 'window' | 'schemaVersion'>,
  protocol: JevProtocol,
  calendar: MarketHours,
  observedAt: string,
  purpose: JevPurpose,
  candidates = jevCycleCandidates(cycle, protocol.candidateSymbols, protocol.marketProfiles),
  enforceMorningEntryCutoff = true,
): Result.Result<IntradaySnapshotQuery, JevContractError | JevAwaitingEvidence> => {
  const end = jevSignalWindowEndMs(Date.parse(observedAt), protocol)
  if (
    cycle.identity.strategyName !== 'jev' ||
    cycle.schemaVersion !== 'bayn.autonomous-cycle.v4' ||
    (hasCompositeEntryProtocol(protocol) &&
      (outsideEquitySession(cycle, calendar) ||
        candidates.length === 0 ||
        candidates.some((symbol) => !protocol.candidateSymbols.includes(symbol)))) ||
    observedAt < cycle.window.submissionOpenAt ||
    observedAt >= (purpose === JevPurpose.Entry ? cycle.window.submissionCutoffAt : cycle.window.executionCloseAt) ||
    (purpose === JevPurpose.Entry &&
      !isContinuousMarket(calendar) &&
      Date.parse(observedAt) >=
        Date.parse(cycle.window.executionCloseAt) - protocol.entryCutoffMinutesBeforeClose * 60_000)
  )
    return Result.fail(new JevContractError({ message: 'Jev observation is outside its native purpose window' }))
  if (
    enforceMorningEntryCutoff &&
    purpose === JevPurpose.Entry &&
    !isContinuousMarket(calendar) &&
    (() => {
      const regularSession = regularEquitySessions(calendar).find(
        (entry) => entry.date === cycle.identity.executionSessionDate,
      )
      return regularSession !== undefined && Date.parse(observedAt) >= jevEquityEntryCutoffMs(protocol, regularSession)
    })()
  )
    return Result.fail(
      new JevAwaitingEvidence({
        message: 'Jev morning equity entry window has closed',
        readiness: DecisionReadinessReason.NoEligibleCandidate,
        availableAt: cycle.window.submissionCutoffAt,
      }),
    )
  if (!isContinuousMarket(calendar) && end <= Date.parse(cycle.window.executionOpenAt))
    return Result.fail(
      new JevAwaitingEvidence({
        message: 'Jev is waiting for the first completed source minute',
        readiness: DecisionReadinessReason.LookbackWarmup,
        availableAt: utcInstantFromEpochMillis(jevFirstSignalDueMs(Date.parse(cycle.window.executionOpenAt), protocol)),
      }),
    )
  return Result.succeed(
    makeJevEntryQuery({
      protocol,
      calendar,
      sessionDate: cycle.identity.executionSessionDate,
      observedAtMs: Date.parse(observedAt),
      candidates,
    }),
  )
}

export const jevBreadthRegimeQuery = (
  cycle: Pick<AutonomousCycle, 'identity' | 'window'>,
  protocol: JevProtocol,
  calendar: MarketHours,
  observedAt: string,
): Result.Result<IntradaySnapshotQuery, JevContractError | JevAwaitingEvidence> => {
  const regularSession = isContinuousMarket(calendar)
    ? undefined
    : regularEquitySessions(calendar).find((entry) => entry.date === cycle.identity.executionSessionDate)
  const observedMs = Date.parse(observedAt)
  const end = Math.floor(observedMs / 60_000) * 60_000
  if (regularSession === undefined || outsideEquitySession(cycle, calendar))
    return Result.fail(new JevContractError({ message: 'Breadth regime query requires a regular equity session' }))
  const regularOpenMs = Date.parse(regularSession.openAt)
  if (end <= regularOpenMs || observedMs <= end)
    return Result.fail(
      new JevAwaitingEvidence({
        message: 'Breadth regime awaits the first completed post-open minute',
        readiness: DecisionReadinessReason.LookbackWarmup,
        availableAt: utcInstantFromEpochMillis(Math.max(regularOpenMs + 60_000, end) + 1),
      }),
    )
  if (observedAt >= regularSession.closeAt)
    return Result.fail(new JevContractError({ message: 'Breadth regime query is past the regular session close' }))
  const expectedMarket = jevMarketForCycle(cycle)
  const market = protocol.marketProfiles.find((profile) => profile.market === expectedMarket.market) ?? expectedMarket
  return Result.succeed({
    sessionDate: cycle.identity.executionSessionDate,
    calendar,
    observedAt,
    purpose: IntradaySnapshotPurpose.BreadthRegime,
    rangeStartAt: regularSession.openAt,
    rangeEndAt: utcInstantFromEpochMillis(end),
    universeId: market.universeId,
    universeSymbolHash: market.universeSymbolHash,
    universe: market.universe,
    symbols: [...protocol.candidateSymbols].sort(),
    feed: market.feed,
    delayClass: market.delayClass,
    sourceTopics: market.sourceTopics,
    maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
    minimumWatermarkLagMs: 0,
  })
}

export const jevPricingQuery = (
  cycle: Pick<AutonomousCycle, 'identity' | 'window'>,
  protocol: JevProtocol,
  calendar: MarketHours,
  observedAt: string,
  symbols: readonly string[],
  purpose: IntradaySnapshotPurpose = IntradaySnapshotPurpose.EntryPricing,
): Result.Result<IntradaySnapshotQuery, JevContractError | JevAwaitingEvidence> => {
  const end = Math.floor(Date.parse(observedAt) / 60_000) * 60_000
  const start = end - 60_000
  if (Date.parse(observedAt) === end)
    return Result.fail(
      new JevAwaitingEvidence({
        message: 'Jev pricing awaits the first observation after the completed-minute boundary',
        readiness: DecisionReadinessReason.LookbackWarmup,
        availableAt: utcInstantFromEpochMillis(end + 1),
      }),
    )
  if (
    cycle.identity.strategyName !== 'jev' ||
    (hasCompositeEntryProtocol(protocol) && outsideEquitySession(cycle, calendar)) ||
    symbols.length === 0 ||
    new Set(symbols).size !== symbols.length ||
    symbols.some((symbol) => !protocol.universe.includes(symbol)) ||
    (!isContinuousMarket(calendar) && start < Date.parse(cycle.window.executionOpenAt)) ||
    end >= Date.parse(cycle.window.executionCloseAt) ||
    Date.parse(observedAt) <= end
  )
    return Result.fail(
      new JevContractError({
        message: 'Jev pricing requires a completed minute, native cycle and canonical universe symbols',
      }),
    )
  const expectedMarket = jevMarketForCycle(cycle)
  const market = protocol.marketProfiles.find((profile) => profile.market === expectedMarket.market) ?? expectedMarket
  return Result.succeed({
    sessionDate: cycle.identity.executionSessionDate,
    calendar,
    observedAt,
    purpose,
    rangeStartAt: utcInstantFromEpochMillis(start),
    rangeEndAt: utcInstantFromEpochMillis(end),
    universeId: market.universeId,
    universeSymbolHash: market.universeSymbolHash,
    universe: market.universe,
    symbols: [...symbols].sort(),
    feed: market.feed,
    delayClass: market.delayClass,
    sourceTopics: market.sourceTopics,
    maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
    minimumWatermarkLagMs: 0,
  })
}

export type JevEntrySessionContext = {
  readonly calendar: Parameters<typeof makeOwnedJevObservation>[0]['snapshot']['manifest']['calendar']
  readonly sessionDate: Parameters<typeof makeOwnedJevObservation>[0]['snapshot']['manifest']['sessionDate']
}

export type JevObservationEvaluationOptions = JevBatchEvaluationOptions & {
  readonly sessionContext?: JevEntrySessionContext
  readonly featureFlags?: BaynFeatureFlags
}

export type JevEntryEligibilityLoader<E, R> =
  | Effect.Effect<Parameters<typeof makeOwnedJevObservation>[0]['equityShortEligibility'], E, R>
  | ((
      symbols: readonly string[],
    ) => Effect.Effect<Parameters<typeof makeOwnedJevObservation>[0]['equityShortEligibility'], E, R>)

export const loadNativeEntryObservation = <E, R>(
  input: Omit<Parameters<typeof makeOwnedJevObservation>[0], 'snapshot'>,
  rangeEndAt: string,
  loadSnapshot: Effect.Effect<Parameters<typeof makeOwnedJevObservation>[0]['snapshot'], E, R>,
  loadEligibility?: JevEntryEligibilityLoader<E, R>,
  sessionContext?: JevEntrySessionContext,
  featureFlags?: BaynFeatureFlags,
) =>
  Effect.gen(function* () {
    const store = yield* CandidateObservationStore
    const latest = yield* store.latestJevWindowEnd({
      cycleId: input.cycleId,
      purpose: input.portfolio.purpose,
    })
    let xenonFilledSymbols: readonly string[] | undefined
    const validateXenonFills = (fills: readonly XenonWindowFill[]) => {
      const { positions, orders } = input.portfolio.brokerState
      return (
        fills.length > 0 &&
        fills.length < input.protocol.maximumPositions &&
        fills.every((fill) => {
          if (fill.cycleId === input.cycleId || fill.authorityGenerationHash !== input.authorityGenerationHash)
            return false
          const position = positions.find((p) => p.symbol === fill.symbol)
          if (position === undefined || BigInt(position.quantityAtoms) === 0n) return false
          const held = BigInt(position.quantityAtoms)
          return orders.some(
            (order) =>
              order.symbol === fill.symbol &&
              order.intentId !== undefined &&
              fill.protectionIntentIds.includes(order.intentId) &&
              order.side === (held < 0n ? OrderSide.Buy : OrderSide.Sell) &&
              order.orderType === OrderType.StopLimit &&
              (order.status === OrderStatus.New || order.status === OrderStatus.Pending) &&
              order.filledQuantityAtoms === '0' &&
              BigInt(order.quantityAtoms ?? '0') === (held < 0n ? -held : held),
          )
        })
      )
    }
    let preloadedSnapshot: Parameters<typeof makeOwnedJevObservation>[0]['snapshot'] | undefined
    const sameWindow = Option.isSome(latest) && latest.value === rangeEndAt
    let unresolvedPredecessor = false
    if (
      isXenonProtocol(input.protocol) &&
      input.portfolio.purpose === JevPurpose.Entry &&
      input.portfolio.concurrentDisjointPositions === true &&
      store.readXenonWindow !== undefined &&
      (sameWindow ||
        (usesXenonExecutionParityV2(input.protocol) && (Option.isNone(latest) || latest.value < rangeEndAt)))
    ) {
      if (sessionContext === undefined) {
        preloadedSnapshot = yield* loadSnapshot
      }
      const { calendar, sessionDate } = sessionContext ?? preloadedSnapshot!.manifest
      const session = isContinuousMarket(calendar)
        ? undefined
        : regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)
      if (session !== undefined) {
        const window = xenonEntryWindow(session, input.protocol, rangeEndAt)
        if (window !== null && (sameWindow || window.startAt !== rangeEndAt)) {
          const fills = yield* store.readXenonWindow({
            cycleId: input.cycleId,
            authorityGenerationHash: input.authorityGenerationHash,
            session,
            protocol: input.protocol,
            rangeEndAt,
          })
          if (fills !== null && validateXenonFills(fills)) {
            xenonFilledSymbols = fills.map(({ symbol }) => symbol).sort()
          } else if (Option.isSome(latest) && latest.value >= window.startAt && fills?.length !== 0) {
            unresolvedPredecessor = true
          }
        }
      }
    }
    if (Option.isSome(latest) && xenonFilledSymbols === undefined) {
      const nextAvailableAt = utcInstantFromEpochMillis(
        jevSignalDueAtMs(
          Math.max(Date.parse(latest.value), Date.parse(rangeEndAt)) + jevSignalIntervalMs,
          input.protocol,
        ),
      )
      if (latest.value >= rangeEndAt)
        return yield* new JevAwaitingFreshWindow({
          message: 'Jev already committed an observation for this completed signal window',
          availableAt: nextAvailableAt,
        })
      if (unresolvedPredecessor)
        return yield* new JevAwaitingEvidence({
          message: 'Xenon cannot verify prior entry outcomes and protection in this basket',
          readiness: DecisionReadinessReason.DecisionPending,
          availableAt: nextAvailableAt,
        })
    }
    // Resolve fresh broker eligibility before fixing the final observation snapshot timestamp so
    // `equityShortIsEligible` always sees a nonnegative age on live IEX entry cuts.
    // For Xenon entries with a symbol-scoped loader, inspect the local snapshot first and only read
    // broker short eligibility for unheld SHORT candidates planned in this window.
    let equityShortEligibility: Parameters<typeof makeOwnedJevObservation>[0]['equityShortEligibility']
    let snapshot: Parameters<typeof makeOwnedJevObservation>[0]['snapshot']
    if (typeof loadEligibility === 'function') {
      const initialSnapshot = preloadedSnapshot ?? (yield* loadSnapshot)
      if (initialSnapshot.manifest.rangeEndAt !== rangeEndAt)
        return yield* new JevContractError({ message: 'Jev signal snapshot differs from its admitted window' })
      if (
        sessionContext !== undefined &&
        (initialSnapshot.manifest.sessionDate !== sessionContext.sessionDate ||
          (initialSnapshot.manifest.calendar !== sessionContext.calendar &&
            !canonicalJsonEqualV1(initialSnapshot.manifest.calendar, sessionContext.calendar)))
      )
        return yield* new JevContractError({ message: 'Jev signal snapshot differs from its session context' })
      const initialStaleSymbols = jevStalePricingSymbols(initialSnapshot)
      if (initialStaleSymbols.length > 0)
        return yield* new JevAwaitingEvidence({
          message: `Jev is waiting for fresh signal pricing for ${initialStaleSymbols.join(', ')}`,
          readiness: DecisionReadinessReason.SnapshotStale,
        })
      const canScopeXenon = isXenonProtocol(input.protocol) && input.portfolio.purpose === JevPurpose.Entry
      const pinnedMega = xenonFilledSymbols?.find((symbol) => portfolioRiskClusterForSymbol(symbol) === 'MEGACAP_TECH')
      const planned = canScopeXenon
        ? xenonEntryOrdersWithFeatures(
            {
              protocol: input.protocol,
              snapshot: initialSnapshot,
              portfolio: input.portfolio,
              ...(input.xenonHistory === undefined ? {} : { xenonHistory: input.xenonHistory }),
              ...(xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols }),
            },
            {
              graceMinutes: isJevProtocolV59(input.protocol) ? 2 : 0,
              ...(featureFlags === undefined ? {} : { featureFlags }),
              eligibleF1Hedge: (order) => pinnedMega === undefined || order.symbol === pinnedMega,
            },
          )
        : undefined
      if (planned !== undefined && Result.isSuccess(planned)) {
        const heldSymbols =
          input.portfolio.concurrentDisjointPositions === true
            ? new Set(
                input.portfolio.brokerState.positions
                  .filter((position) => BigInt(position.quantityAtoms) !== 0n)
                  .map((position) => position.symbol),
              )
            : undefined
        const concurrentCapacityReached =
          heldSymbols !== undefined && heldSymbols.size >= input.protocol.maximumPositions
        const checkPostStopCooldown =
          hasPostStopCooldownProtocol(input.protocol) && input.portfolio.purpose === JevPurpose.Entry
        const cooldownWindow = checkPostStopCooldown
          ? postStopCooldownWindowForProtocol(input.protocol, initialSnapshot.manifest.observedAt)
          : undefined
        const shortSymbolSet = new Set<string>()
        if (!concurrentCapacityReached) {
          const isShortAllowedByCooldown = (symbol: string) =>
            !(
              checkPostStopCooldown &&
              isSideInPostStopCooldown(input.portfolio.sessionStoppedSides, symbol, 'SHORT', cooldownWindow)
            )
          let needShortMegaHedgePeers = false
          let needShortSemiPeers = false
          let needShortEtfPeers = false
          for (const ctx of planned.success) {
            const { symbol, side, tag } = ctx.order
            if (heldSymbols?.has(symbol) === true) continue
            if (side === 'SHORT') {
              if (tag === 'F1_MEGA_HEDGE') needShortMegaHedgePeers = true
              else if (tag === 'F1_DIR_SEMI' || tag === 'P2_MID_SEMI') needShortSemiPeers = true
              else if (tag === 'F1_DIR_ETF' || tag === 'F3_W1B_ETF' || tag === 'P2_MID_ETF') needShortEtfPeers = true
            }
            if (!isShortAllowedByCooldown(symbol)) continue
            if (
              side === 'SHORT' ||
              (checkPostStopCooldown &&
                isSideInPostStopCooldown(input.portfolio.sessionStoppedSides, symbol, 'LONG', cooldownWindow))
            ) {
              shortSymbolSet.add(symbol)
            }
          }
          if (
            usesXenonJevSystemOneFilter(input.protocol) &&
            (needShortMegaHedgePeers || needShortSemiPeers || needShortEtfPeers)
          ) {
            const candidates = initialSnapshot.manifest.candidateSymbols ?? input.protocol.candidateSymbols
            const frozenInputs: Readonly<Record<string, readonly [number, number]>> = defaultXenonFrozenRankingInputs
            for (const symbol of candidates) {
              if (heldSymbols?.has(symbol) === true || !isShortAllowedByCooldown(symbol)) continue
              const cluster = portfolioRiskClusterForSymbol(symbol)
              const halfSpreadBps = frozenInputs[symbol]?.[0]
              if (
                needShortMegaHedgePeers &&
                cluster === 'MEGACAP_TECH' &&
                halfSpreadBps !== undefined &&
                halfSpreadBps <= defaultXenonIntradayCorePolicy.maxMegaHalfSpreadBps
              ) {
                shortSymbolSet.add(symbol)
              }
              if (
                needShortSemiPeers &&
                cluster === 'SEMICONDUCTORS' &&
                halfSpreadBps !== undefined &&
                halfSpreadBps <= defaultXenonIntradayCorePolicy.maxSemiHalfSpreadBps
              ) {
                shortSymbolSet.add(symbol)
              }
              if (needShortEtfPeers && cluster === 'BROAD_INDEX') {
                shortSymbolSet.add(symbol)
              }
            }
          }
        }
        const shortSymbols = [...shortSymbolSet].sort()
        if (shortSymbols.length === 0) {
          equityShortEligibility = undefined
          snapshot = initialSnapshot
        } else {
          equityShortEligibility = yield* loadEligibility(shortSymbols)
          snapshot = yield* loadSnapshot
        }
      } else {
        const fallbackSymbols = [...(initialSnapshot.manifest.candidateSymbols ?? input.protocol.candidateSymbols)]
        equityShortEligibility = yield* loadEligibility(fallbackSymbols)
        snapshot = yield* loadSnapshot
      }
    } else {
      equityShortEligibility = loadEligibility === undefined ? input.equityShortEligibility : yield* loadEligibility
      snapshot =
        preloadedSnapshot === undefined || loadEligibility !== undefined ? yield* loadSnapshot : preloadedSnapshot
    }
    if (snapshot.manifest.rangeEndAt !== rangeEndAt)
      return yield* new JevContractError({ message: 'Jev signal snapshot differs from its admitted window' })
    if (
      sessionContext !== undefined &&
      (snapshot.manifest.sessionDate !== sessionContext.sessionDate ||
        (snapshot.manifest.calendar !== sessionContext.calendar &&
          !canonicalJsonEqualV1(snapshot.manifest.calendar, sessionContext.calendar)))
    )
      return yield* new JevContractError({ message: 'Jev signal snapshot differs from its session context' })
    const staleSymbols = jevStalePricingSymbols(snapshot)
    if (staleSymbols.length > 0)
      return yield* new JevAwaitingEvidence({
        message: `Jev is waiting for fresh signal pricing for ${staleSymbols.join(', ')}`,
        readiness: DecisionReadinessReason.SnapshotStale,
      })
    const inputAvailableAt = yield* currentUtcInstant
    const source = yield* Effect.suspend(() =>
      Effect.fromResult(
        makeOwnedJevObservation({
          ...input,
          ...(xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols }),
          ...(equityShortEligibility === undefined ? {} : { equityShortEligibility }),
          snapshot,
        }),
      ),
    ).pipe(
      // A producer may be ahead within the feed's clock-skew allowance. Jev still needs a causal cut.
      Effect.mapError((cause) =>
        cause instanceof JevContractError &&
        cause.observationCheck === JevObservationCheck.Snapshot &&
        isIntradaySnapshotPending(cause.cause)
          ? new JevAwaitingEvidence({
              message: cause.cause.message,
              readiness: DecisionReadinessReason.SnapshotStale,
            })
          : cause,
      ),
      withObservedStage('bayn.jev.observation', { isPendingError: (cause) => cause instanceof JevAwaitingEvidence }),
    )
    return {
      snapshot: source.verified.snapshot,
      observation: { payload: source.payload, contentHash: source.verified.contentHash },
      source,
      inputAvailableAt,
    }
  })

// Admit the durable decision window before materializing expensive signal history.
// The supplied effect stays lazy; position protection is evaluated by the caller first.
export const evaluateJevObservationFromSnapshot = <E, R>(
  input: Omit<Parameters<typeof makeOwnedJevObservation>[0], 'snapshot'>,
  rangeEndAt: string,
  loadSnapshot: Effect.Effect<Parameters<typeof makeOwnedJevObservation>[0]['snapshot'], E, R>,
  planVersion: JevBatchPlanVersion,
  options: JevObservationEvaluationOptions = {},
  loadEligibility?: JevEntryEligibilityLoader<E, R>,
) =>
  Effect.gen(function* () {
    const { snapshot, observation, batchPlan, saved, preparation } = yield* Effect.gen(function* () {
      const deferred = yield* Effect.serviceOption(JevInferenceWorkStore)
      if (Option.isSome(deferred)) {
        const resumed = yield* deferred.value.resume(input.cycleId, input.authorityGenerationHash)
        if (resumed !== null) {
          const batches = yield* JevBatchStore
          const retained = yield* batches.read(resumed.batchId)
          const preparation = retained === null ? undefined : retainedJevBatchPreparation(retained)
          const original =
            preparation === undefined
              ? yield* resumed.loadSource
              : {
                  observation: preparation.source.payload,
                  snapshot: preparation.source.verified.snapshot,
                  contentHash: preparation.source.verified.contentHash,
                }
          const resumeCheckAt = yield* Clock.currentTimeMillis
          const isUnconsumedExpiredResumed =
            retained !== null &&
            retained.result === null &&
            retained.plan.batchId === resumed.batchId &&
            resumeCheckAt >= Date.parse(retained.plan.expiresAt)
          if (isUnconsumedExpiredResumed) {
            const windowOpen =
              options.admissionDeadlineAt === undefined ||
              resumeCheckAt + input.protocol.inferenceValidityMs <= options.admissionDeadlineAt
            if (!windowOpen) {
              return yield* new JevAwaitingEvidence({
                message: 'Entry admission cannot cover the original inference interval; awaiting its successor',
                readiness: DecisionReadinessReason.DecisionPending,
                ...(options.admissionDeadlineAt === undefined
                  ? {}
                  : { availableAt: utcInstantFromEpochMillis(options.admissionDeadlineAt) }),
              })
            }
          } else if (
            retained === null ||
            retained.result === null ||
            retained.plan.batchId !== resumed.batchId ||
            retained.plan.cycleId !== input.cycleId ||
            retained.plan.authorityGenerationHash !== input.authorityGenerationHash ||
            retained.plan.schemaVersion !== planVersion ||
            retained.plan.protocolHash !== (yield* Effect.fromResult(canonicalHashV1Result(input.protocol))) ||
            retained.plan.observationHash !== original.contentHash ||
            original.snapshot.manifest.rangeEndAt > rangeEndAt ||
            resumeCheckAt >= Date.parse(retained.plan.expiresAt) ||
            (options.admissionDeadlineAt !== undefined && resumeCheckAt >= options.admissionDeadlineAt)
          ) {
            return yield* new JevAwaitingEvidence({
              message: 'Completed Jev inference no longer matches the current admission',
              readiness: DecisionReadinessReason.InferenceExpired,
            })
          } else {
            return {
              snapshot: original.snapshot,
              observation: { payload: original.observation, contentHash: original.contentHash },
              batchPlan: retained.plan,
              saved: retained,
              preparation,
            }
          }
        }
      }
      const pending = yield* recoverPendingJevBatches(input.cycleId, input.authorityGenerationHash)
      if (pending.length > 0) {
        return yield* new JevAwaitingEvidence({
          message: 'A committed Jev batch still awaits its original deadline',
          availableAt: utcInstantFromEpochMillis(
            pending.reduce(
              (earliest, plan) => Math.min(earliest, Date.parse(plan.expiresAt)),
              options.admissionDeadlineAt ?? Number.POSITIVE_INFINITY,
            ),
          ),
          readiness: DecisionReadinessReason.DecisionPending,
        })
      }
      const beforeSourceAt = yield* Clock.currentTimeMillis
      if (options.admissionDeadlineAt !== undefined && beforeSourceAt >= options.admissionDeadlineAt) {
        return yield* new JevAwaitingEvidence({
          message: 'Entry admission expired before Jev observation dispatch',
          readiness: DecisionReadinessReason.DecisionPending,
        })
      }
      // A nearly spent lease must leave the next minute unconsumed for its successor.
      // Existing admitted work above retains its original, possibly shorter remaining lifetime.
      if (
        options.admissionDeadlineAt !== undefined &&
        beforeSourceAt + input.protocol.inferenceValidityMs > options.admissionDeadlineAt
      ) {
        return yield* new JevAwaitingEvidence({
          message: 'Entry admission cannot cover the original inference interval; awaiting its successor',
          readiness: DecisionReadinessReason.DecisionPending,
          availableAt: utcInstantFromEpochMillis(options.admissionDeadlineAt),
        })
      }
      const { snapshot, observation, source, inputAvailableAt } = yield* loadNativeEntryObservation(
        input,
        rangeEndAt,
        loadSnapshot,
        loadEligibility,
        options.sessionContext,
        options.featureFlags,
      )
      if (
        options.admissionDeadlineAt !== undefined &&
        (yield* Clock.currentTimeMillis) >= options.admissionDeadlineAt
      ) {
        return yield* new JevAwaitingEvidence({
          message: 'Entry admission expired before Jev batch admission',
          readiness: DecisionReadinessReason.DecisionPending,
        })
      }
      const inferenceExpiresAt = Date.parse(observation.payload.observedAt) + input.protocol.inferenceValidityMs
      if (options.admissionDeadlineAt !== undefined && inferenceExpiresAt > options.admissionDeadlineAt) {
        return yield* new JevAwaitingEvidence({
          message: 'Entry admission cannot cover the original inference interval; awaiting its successor',
          readiness: DecisionReadinessReason.DecisionPending,
          availableAt: utcInstantFromEpochMillis(options.admissionDeadlineAt),
        })
      }
      const batch = yield* Effect.suspend(() =>
        Effect.fromResult(
          prepareJevTradingSignalBatch(
            source,
            utcInstantFromEpochMillis(inferenceExpiresAt),
            planVersion,
            options.featureFlags === undefined ? undefined : { featureFlags: options.featureFlags },
          ),
        ),
      ).pipe(
        Effect.tap(({ plan }) =>
          Effect.gen(function* () {
            yield* Effect.annotateCurrentSpan({
              'bayn.entry_timing.batch_id': plan.batchId,
              'bayn.entry_timing.observation_hash': plan.observationHash,
              'bayn.entry_timing.snapshot_hash': snapshot.manifest.contentHash,
              'bayn.entry_timing.input_available_at': inputAvailableAt,
            })
            if (
              input.portfolio.purpose === JevPurpose.Entry &&
              (plan.schemaVersion === JevBatchPlanVersion.V8 || plan.schemaVersion === JevBatchPlanVersion.Ablation)
            )
              yield* Effect.annotateCurrentSpan('bayn.entry_timing.deterministic_selected_at', yield* currentUtcInstant)
          }),
        ),
        withObservedStage('bayn.jev.batch-plan'),
      )
      if (
        options.admissionDeadlineAt !== undefined &&
        (yield* Clock.currentTimeMillis) >= options.admissionDeadlineAt
      ) {
        return yield* new JevAwaitingEvidence({
          message: 'Entry admission expired before Jev provider dispatch',
          readiness: DecisionReadinessReason.DecisionPending,
        })
      }
      const saved = yield* evaluateJevBatch(batch, options).pipe(
        Effect.catchTag('JevBatchExpired', (cause) =>
          Effect.logWarning('Jev observation expired before batch admission').pipe(
            Effect.annotateLogs({
              batchId: cause.batchId,
              cycleId: cause.cycleId,
              observedAt: cause.observedAt,
              expiresAt: cause.expiresAt,
              checkedAt: cause.checkedAt,
              admissionLagMs: Date.parse(cause.checkedAt) - Date.parse(cause.observedAt),
            }),
            Effect.andThen(
              Effect.fail(
                new JevAwaitingEvidence({
                  message: 'The committed Jev observation expired before batch admission',
                  readiness: DecisionReadinessReason.InferenceExpired,
                }),
              ),
            ),
          ),
        ),
      )
      return {
        snapshot,
        observation,
        batchPlan: batch.plan,
        saved,
        preparation: saved.plan.batchId === batch.plan.batchId ? batch : undefined,
      }
    })
    yield* Effect.logInfo(candidateObservationLog(observation))
    const decidedAt = yield* currentUtcInstant
    const decidedAtMs = Date.parse(decidedAt)
    const batchExpiresAtMs = Date.parse(saved.plan.expiresAt)
    if (saved.result === null) {
      const deadlineMs = Math.min(batchExpiresAtMs, options.admissionDeadlineAt ?? batchExpiresAtMs)
      if (Date.parse(saved.plan.observedAt) <= decidedAtMs && decidedAtMs < deadlineMs)
        return yield* new JevAwaitingEvidence({
          message: 'Jev batch is awaiting its durable result',
          availableAt: utcInstantFromEpochMillis(deadlineMs),
          readiness: DecisionReadinessReason.DecisionPending,
        })
      return yield* new JevAwaitingEvidence({
        message: jevAvailabilityMessage(JevAvailabilityReason.NotCommitted),
        readiness:
          decidedAtMs >= deadlineMs
            ? DecisionReadinessReason.InferenceExpired
            : DecisionReadinessReason.InferenceUnavailable,
      })
    }
    const availability =
      preparation !== undefined && preparation.plan.batchId === saved.plan.batchId
        ? usablePreparedJevBatchInferences(preparation.preparedPlan, saved.result, decidedAtMs, planVersion)
        : usableEntryBatchInferences(saved.plan, saved.result, decidedAtMs, planVersion)
    if (Result.isFailure(availability)) {
      // Explain verified source exclusions without reclassifying expired or corrupt evidence.
      // This remains a failed observation and cannot authorize a no-entry decision or an order.
      const sourceExclusions = batchPlan.candidates.flatMap((candidate) =>
        candidate.status === JevCandidatePlanStatus.Excluded &&
        (candidate.reason === JevSourceExclusion.NotReady || candidate.reason === JevSourceExclusion.Freshness)
          ? [{ symbol: candidate.symbol, reason: candidate.reason }]
          : [],
      )
      if (
        saved.plan.batchId === batchPlan.batchId &&
        decidedAtMs >= Date.parse(saved.result.completedAt) &&
        decidedAtMs < batchExpiresAtMs &&
        batchPlan.candidates.every(({ status }) => status === JevCandidatePlanStatus.Excluded) &&
        sourceExclusions.length > 0 &&
        Result.isSuccess(decodeJevBatchPlan(saved.plan)) &&
        Result.isSuccess(decodeJevBatchResult(batchPlan, saved.result))
      ) {
        return yield* new JevAwaitingEvidence({
          message: `Jev has no inference candidate because market evidence is unavailable: ${sourceExclusions
            .map((candidate) => `${candidate.symbol} (${candidate.reason})`)
            .join(', ')}`,
          availableAt: utcInstantFromEpochMillis(
            jevSignalDueAtMs(Date.parse(rangeEndAt) + jevSignalIntervalMs, input.protocol),
          ),
          readiness: sourceExclusions.some((candidate) => candidate.reason === JevSourceExclusion.NotReady)
            ? DecisionReadinessReason.SnapshotUnavailable
            : DecisionReadinessReason.SnapshotStale,
        })
      }
      const reason =
        availability.failure._tag === 'JevEvidenceError'
          ? (availability.failure.availabilityReason ?? JevAvailabilityReason.InvalidEvidence)
          : JevAvailabilityReason.InvalidEvidence
      const expired =
        reason === JevAvailabilityReason.OutsideValidityWindow &&
        decidedAtMs >= Date.parse(saved.result.completedAt) &&
        decidedAtMs >= batchExpiresAtMs
      return yield* new JevAwaitingEvidence({
        message: jevAvailabilityMessage(reason),
        readiness: expired ? DecisionReadinessReason.InferenceExpired : DecisionReadinessReason.InferenceUnavailable,
      })
    }
    return {
      snapshot,
      evidence: { observation: observation.payload, batchPlan: saved.plan, batchResult: saved.result, decidedAt },
      preparation,
    }
  })

export const evaluateJevObservation = (input: Parameters<typeof makeOwnedJevObservation>[0]) =>
  evaluateJevObservationFromSnapshot(
    input,
    input.snapshot.manifest.rangeEndAt,
    Effect.succeed(input.snapshot),
    JevBatchPlanVersion.V8,
  ).pipe(Effect.map(({ evidence }) => evidence))

const isStaleTradeAnchoredRejection = (reason: TradeAnchoredEntryRejectionReason | null): boolean =>
  reason === TradeAnchoredEntryRejectionReason.StaleQuote ||
  reason === TradeAnchoredEntryRejectionReason.FutureQuote ||
  reason === TradeAnchoredEntryRejectionReason.StaleTrade ||
  reason === TradeAnchoredEntryRejectionReason.FutureTrade

export const compileJevEntry = (
  decision: ProtectedEntryTarget,
  decisionSnapshot: StrategyMarketSnapshot,
  pricingSnapshot: StrategyMarketSnapshot,
  _options?: { readonly featureFlags?: BaynFeatureFlags },
) =>
  Result.gen(function* () {
    if (!sameIntradaySource(decisionSnapshot.manifest, pricingSnapshot.manifest))
      return yield* Result.fail(
        new JevContractError({ message: 'Entry pricing must use the same market source as its signal' }),
      )
    const symbols = [...decision.selectedSymbols].sort()
    const planningTargetWeights = jevPlanningTargetWeights(decision)
    const isIntradayAlpha = isIntradayAlphaTarget(decision)
    const protocol = decision.evidence.observation.protocol
    const usesEquityFunding =
      !isIntradayAlpha &&
      usesTimedAlphaFilter(protocol) &&
      symbols.some((symbol) => instrumentMarket(symbol) === MarketKind.Equity)
    const effectiveSizingMode: EntrySizingMode = usesEquityFunding
      ? executionRiskParityMode(protocol)
      : defaultEntrySizingMode
    const useTradeAnchored =
      usesEquityFunding ||
      (!isIntradayAlpha &&
        usesXenonExecutionParityV2(protocol) &&
        symbols.some((symbol) => instrumentMarket(symbol) === MarketKind.Equity))
    const useRiskParity = usesEquityFunding
    const tradeAnchoredDecisions: Record<string, TradeAnchoredEntryDecision> = {}
    const pricingBuckets: Record<string, Trailing5sTradeBucket | null> = {}

    const baseQuotePrices = isIntradayAlpha
      ? yield* Result.gen(function* () {
          const expectedBarMs = Date.parse(decisionSnapshot.manifest.rangeEndAt) - 60_000
          const bidPriceMicros: Record<string, string> = {}
          const askPriceMicros: Record<string, string> = {}
          for (const symbol of symbols) {
            const bar = decisionSnapshot.bars.find(
              (entry) => entry.symbol === symbol && Date.parse(entry.eventAt) === expectedBarMs,
            )
            if (bar === undefined || !Number.isFinite(bar.close) || bar.close <= 0) {
              return yield* Result.fail(
                new JevContractError({ message: `Intraday alpha target ${symbol} lacks completed bar close` }),
              )
            }
            const down = quantizeInstrumentPriceMicros(
              symbol,
              yield* priceNumberToMicros(bar.close, `bar close for ${symbol}`, 'DOWN'),
              'DOWN',
            )
            const up = quantizeInstrumentPriceMicros(
              symbol,
              yield* priceNumberToMicros(bar.close, `bar close for ${symbol}`, 'UP'),
              'UP',
            )
            if (down <= 0n || up <= 0n) {
              return yield* Result.fail(
                new JevContractError({
                  message: `Intraday alpha bar close for ${symbol} is outside exact price domain`,
                }),
              )
            }
            bidPriceMicros[symbol] = down.toString()
            askPriceMicros[symbol] = up.toString()
          }
          return {
            bidPriceMicros: Object.freeze(bidPriceMicros),
            askPriceMicros: Object.freeze(askPriceMicros),
          }
        })
      : yield* adverseQuotePrices(pricingSnapshot, symbols)

    let quotePrices = baseQuotePrices
    if (useTradeAnchored) {
      const bidPriceMicros: Record<string, string> = { ...baseQuotePrices.bidPriceMicros }
      const askPriceMicros: Record<string, string> = { ...baseQuotePrices.askPriceMicros }
      const expectedPricingBarMs = Date.parse(pricingSnapshot.manifest.rangeEndAt) - 60_000
      const expectedDecisionBarMs = Date.parse(decisionSnapshot.manifest.rangeEndAt) - 60_000
      for (const symbol of symbols) {
        if (jevMarketForSymbol(symbol).market !== MarketKind.Equity) continue
        const plan = decision.exitPolicy.plans[symbol]
        const quote = pricingSnapshot.latestQuotes[symbol]
        if (plan === undefined || quote === undefined) {
          return yield* Result.fail(new JevContractError({ message: `Jev target ${symbol} lacks execution pricing` }))
        }
        const flatExclusion = yield* jevEntryQuoteExclusion(quote)
        // Tight quotes within the normal flat spread cap pass natively without requiring a fresh trade print;
        // zero displayed size fails closed through the standard eligibility guard below.
        if (flatExclusion === null || flatExclusion === JevEntryExclusion.DisplayedSize) continue
        let latestTrade: StrategyMarketSnapshot['trades'][number] | undefined
        for (const trade of pricingSnapshot.trades) {
          if (trade.symbol !== symbol) continue
          if (latestTrade === undefined || compareIntradayInstants(latestTrade.eventAt, trade.eventAt) <= 0)
            latestTrade = trade
        }
        if (latestTrade === undefined) {
          for (const trade of decisionSnapshot.trades) {
            if (trade.symbol !== symbol) continue
            if (latestTrade === undefined || compareIntradayInstants(latestTrade.eventAt, trade.eventAt) <= 0)
              latestTrade = trade
          }
        }
        if (latestTrade === undefined) {
          return yield* Result.fail(
            new JevAwaitingEvidence({
              message: `Jev target ${symbol} lacks a fresh execution trade for trade-anchored entry`,
              readiness: DecisionReadinessReason.NoEligibleCandidate,
            }),
          )
        }
        const bar =
          pricingSnapshot.bars.find(
            (entry) => entry.symbol === symbol && Date.parse(entry.eventAt) === expectedPricingBarMs,
          ) ??
          decisionSnapshot.bars.find(
            (entry) => entry.symbol === symbol && Date.parse(entry.eventAt) === expectedDecisionBarMs,
          )
        if (bar === undefined || !Number.isFinite(bar.close) || bar.close <= 0) {
          return yield* Result.fail(
            new JevContractError({
              message: `Jev target ${symbol} lacks completed bar close for trade-anchored entry`,
            }),
          )
        }
        const short = isShortExitPlan(plan)
        const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
        const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
        const tradeMicros = yield* priceNumberToMicros(latestTrade.price, 'trade', 'NEAREST')
        const barCloseMicros = yield* priceNumberToMicros(bar.close, `bar close for ${symbol}`, 'NEAREST')
        const policy = tradeAnchoredEntryPolicyForProtocol(protocol)
        const useV2 = isTradeAnchoredEntryPolicyV2(policy)
        const trailing5sTradeBucket = useV2 ? yield* trailing5sTradeBucketForSymbol(pricingSnapshot, symbol) : undefined
        const anchored = yield* Result.try({
          try: () =>
            evaluateTradeAnchoredEntryPrice({
              policy,
              observation: {
                symbol,
                side: short ? TradeAnchoredEntrySide.Short : TradeAnchoredEntrySide.Long,
                feed: pricingSnapshot.manifest.feed,
                observedAt: pricingSnapshot.manifest.observedAt,
                quote: {
                  bidPriceMicros: bid.toString(),
                  askPriceMicros: ask.toString(),
                  eventAt: quote.eventAt,
                  ...(quote.ingestedAt === undefined ? {} : { ingestedAt: quote.ingestedAt }),
                },
                freshTrade: {
                  priceMicros: tradeMicros.toString(),
                  eventAt: latestTrade.eventAt,
                  ...(latestTrade.ingestedAt === undefined ? {} : { ingestedAt: latestTrade.ingestedAt }),
                },
                completedBarClosePriceMicros: barCloseMicros.toString(),
                ...(useV2 ? { prior1mVolumeShares: prior1mBarVolumeWholeShares(bar.volume) } : {}),
                ...(trailing5sTradeBucket === undefined ? {} : { trailing5sTradeBucket }),
                stopPriceMicros: plan.levels.stopPriceMicros,
                takeProfitPriceMicros: plan.levels.profitLimitPriceMicros,
              },
            }),
          catch: (cause) =>
            new JevContractError({ message: `Trade-anchored entry evaluation failed for ${symbol}`, cause }),
        })
        if (!anchored.admitted || anchored.entryLimitPriceMicros === null) {
          return yield* Result.fail(
            new JevAwaitingEvidence({
              message: `Jev target ${symbol} rejected by trade-anchored entry gate: ${anchored.rejectionReason ?? 'UNKNOWN'}`,
              readiness: isStaleTradeAnchoredRejection(anchored.rejectionReason)
                ? DecisionReadinessReason.SnapshotStale
                : DecisionReadinessReason.NoEligibleCandidate,
            }),
          )
        }
        tradeAnchoredDecisions[symbol] = anchored
        if (useV2) pricingBuckets[symbol] = trailing5sTradeBucket ?? null
        if (short) {
          bidPriceMicros[symbol] = anchored.entryLimitPriceMicros
          if (BigInt(askPriceMicros[symbol]!) < BigInt(anchored.entryLimitPriceMicros)) {
            askPriceMicros[symbol] = anchored.entryLimitPriceMicros
          }
        } else {
          askPriceMicros[symbol] = anchored.entryLimitPriceMicros
          if (BigInt(bidPriceMicros[symbol]!) > BigInt(anchored.entryLimitPriceMicros)) {
            bidPriceMicros[symbol] = anchored.entryLimitPriceMicros
          }
        }
      }
      quotePrices = {
        bidPriceMicros: Object.freeze(bidPriceMicros),
        askPriceMicros: Object.freeze(askPriceMicros),
      }
    }

    const plannedEntryPriceMicros: Record<string, string> = {}
    if (useRiskParity) {
      for (const symbol of symbols) {
        const plan = decision.exitPolicy.plans[symbol]
        if (plan !== undefined) plannedEntryPriceMicros[symbol] = entryPlanPriceMicros(plan).toString()
      }
    }

    const enforceShortBidDepth = !isIntradayAlpha && hasShortBidDepthGateProtocol(protocol)
    const enforceTargetWeightCap = !isIntradayAlpha && isJevProtocolV52OrNewer(protocol)
    const buySizingInput = {
      plans: decision.exitPolicy.plans,
      askPriceMicros: quotePrices.askPriceMicros,
      targetWeights: Object.fromEntries(
        Object.entries(planningTargetWeights).map(([symbol, weight]) => [symbol, Math.max(0, weight)]),
      ),
      capitalMicros: decision.evidence.observation.portfolio.brokerState.account.equityMicros,
      precision: protocol.executionModel.precision,
      ...(useRiskParity
        ? {
            sizingMode: effectiveSizingMode,
            plannedEntryPriceMicros,
            ...(enforceTargetWeightCap ? { enforceTargetWeightCap: true } : {}),
          }
        : {}),
    }
    const sellSizingInput = {
      bidPriceMicros: quotePrices.bidPriceMicros,
      bidSize: Object.fromEntries(
        symbols.map((symbol) => [symbol, pricingSnapshot.latestQuotes[symbol]?.bidSize ?? 0]),
      ),
      targetWeights: planningTargetWeights,
      capitalMicros: decision.evidence.observation.portfolio.brokerState.account.equityMicros,
      precision: protocol.executionModel.precision,
      plans: decision.exitPolicy.plans,
      ...(isIntradayAlpha ? { ignoreDisplayedBidSize: true } : {}),
      ...(enforceShortBidDepth ? { minimumBidDepthCoverageBps: defaultMinimumShortBidDepthCoverageBps } : {}),
      ...(isJevProtocolV56OrNewer(protocol)
        ? { collateralCapitalMicros: decision.evidence.observation.portfolio.brokerState.account.buyingPowerMicros }
        : {}),
      ...(usesXenonExecutionParityV2(protocol) && !isIntradayAlpha
        ? (() => {
            const gate = shortLiquidityGatePolicyForProtocol(protocol)
            return gate === undefined ? {} : { shortLiquidityGatePolicy: gate }
          })()
        : {}),
      ...(useRiskParity
        ? {
            sizingMode: effectiveSizingMode,
            plannedEntryPriceMicros,
            ...(enforceTargetWeightCap ? { enforceTargetWeightCap: true } : {}),
          }
        : {}),
    }

    let maximumBuyQuantityAtoms: Record<string, string>
    let maximumSellQuantityAtoms: Readonly<Record<string, string>>
    let riskParityDecisions: Readonly<Record<string, RiskParitySizingDecision>> | undefined

    if (useRiskParity) {
      const evaluatedBuy = yield* evaluateFundedBuySizing(buySizingInput)
      const evaluatedSell = yield* evaluateFundedSellSizing(sellSizingInput)
      const combinedDecisions: Record<string, RiskParitySizingDecision> = {
        ...evaluatedBuy.riskParityDecisions,
        ...evaluatedSell.riskParityDecisions,
      }
      for (const [symbol, rpDecision] of Object.entries(combinedDecisions)) {
        if (!rpDecision.effectiveStopGuard.admitted) {
          return yield* Result.fail(
            new JevAwaitingEvidence({
              message: `Jev target ${symbol} failed post-drift effective stop floor guard: ${rpDecision.effectiveStopGuard.rejectionReason ?? 'INVALID_BRACKET_GEOMETRY'}`,
              readiness: DecisionReadinessReason.NoEligibleCandidate,
            }),
          )
        }
      }
      maximumBuyQuantityAtoms = { ...evaluatedBuy.quantities }
      maximumSellQuantityAtoms = evaluatedSell.quantities
      riskParityDecisions = Object.freeze(combinedDecisions)
    } else {
      maximumBuyQuantityAtoms = { ...(yield* maximumFundedBuyQuantities(buySizingInput)) }
      maximumSellQuantityAtoms = yield* maximumFundedSellQuantities(sellSizingInput)
    }

    // Fail-closed live execution verification for v57 short liquidity gate without mutating
    // `sellSizingInput`, so `shadow-decision-contract.ts` reproduces exact `maximumSellQuantityAtoms`.
    const shortLiquidityGatePolicy = shortLiquidityGatePolicyForProtocol(protocol)
    if (shortLiquidityGatePolicy !== undefined) {
      const expectedPricingBarMs = Date.parse(pricingSnapshot.manifest.rangeEndAt) - 60_000
      const expectedDecisionBarMs = Date.parse(decisionSnapshot.manifest.rangeEndAt) - 60_000
      for (const symbol of symbols) {
        const plan = decision.exitPolicy.plans[symbol]
        if (plan === undefined || !isShortExitPlan(plan)) continue
        const qtyAtoms = BigInt(maximumSellQuantityAtoms[symbol] ?? '0')
        if (qtyAtoms <= 0n) continue
        const quote = pricingSnapshot.latestQuotes[symbol]
        if (quote === undefined) {
          return yield* Result.fail(
            new JevContractError({ message: `Jev short target ${symbol} lacks execution quote` }),
          )
        }
        const bar =
          pricingSnapshot.bars.find(
            (entry) => entry.symbol === symbol && Date.parse(entry.eventAt) === expectedPricingBarMs,
          ) ??
          decisionSnapshot.bars.find(
            (entry) => entry.symbol === symbol && Date.parse(entry.eventAt) === expectedDecisionBarMs,
          )
        const prior1mVolumeShares =
          bar !== undefined && Number.isFinite(bar.volume) && bar.volume > 0 ? BigInt(Math.floor(bar.volume)) : 0n
        let latestTrade: StrategyMarketSnapshot['trades'][number] | undefined
        for (const trade of pricingSnapshot.trades) {
          if (trade.symbol !== symbol) continue
          if (latestTrade === undefined || compareIntradayInstants(latestTrade.eventAt, trade.eventAt) <= 0)
            latestTrade = trade
        }
        if (latestTrade === undefined) {
          for (const trade of decisionSnapshot.trades) {
            if (trade.symbol !== symbol) continue
            if (latestTrade === undefined || compareIntradayInstants(latestTrade.eventAt, trade.eventAt) <= 0)
              latestTrade = trade
          }
        }
        const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
        const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
        const tightFreshQuoteConfirmed =
          bid > 0n &&
          ask >= bid &&
          quote.bidSize > 0 &&
          quote.askSize > 0 &&
          (ask - bid) * 20_000n <= BigInt(shortLiquidityGatePolicy.tightQuoteFallbackMaxSpreadBps) * (ask + bid)
        const barCloseMicros =
          bar !== undefined && Number.isFinite(bar.close) && bar.close > 0
            ? yield* priceNumberToMicros(bar.close, `bar close for ${symbol}`, 'NEAREST')
            : null
        const tradeMicros =
          latestTrade !== undefined
            ? yield* priceNumberToMicros(latestTrade.price, `trade for ${symbol}`, 'NEAREST')
            : undefined
        const bidQty = quantityFromNumber(quote.bidSize)
        const entryBidMicros = BigInt(quotePrices.bidPriceMicros[symbol] ?? '0')
        const plannedNotionalMicros = (qtyAtoms * entryBidMicros + 999_999_999n) / 1_000_000_000n
        const gateDecision = evaluateShortLiquidityGateV2(
          {
            symbol,
            side: 'SHORT',
            plannedQuantityAtoms: qtyAtoms,
            plannedNotionalMicros,
            prior1mVolumeShares,
            ...(Result.isSuccess(bidQty) ? { displayedBidQuantityAtoms: bidQty.success } : {}),
            observedAt: pricingSnapshot.manifest.observedAt,
            ...(latestTrade !== undefined && tradeMicros !== undefined
              ? {
                  freshTrade: {
                    priceMicros: tradeMicros.toString(),
                    eventAt: latestTrade.eventAt,
                    ...(latestTrade.ingestedAt === undefined ? {} : { ingestedAt: latestTrade.ingestedAt }),
                  },
                }
              : {}),
            ...(barCloseMicros === null ? {} : { completedBarClosePriceMicros: barCloseMicros }),
            tightFreshQuoteConfirmed,
          },
          shortLiquidityGatePolicy,
        )
        if (!gateDecision.admitted) {
          return yield* Result.fail(
            new JevAwaitingEvidence({
              message: `Jev short target ${symbol} rejected by short liquidity gate v2: ${gateDecision.rejectionReasons.join(',')}`,
              readiness: isStaleShortLiquidityRejection(gateDecision.rejectionReasons)
                ? DecisionReadinessReason.SnapshotStale
                : DecisionReadinessReason.NoEligibleCandidate,
            }),
          )
        }
      }
    }

    const entryQuotes: Record<string, EntryQuoteFreshness> = {}
    for (const symbol of symbols) {
      const plan = decision.exitPolicy.plans[symbol]
      const quote = pricingSnapshot.latestQuotes[symbol]
      const originalQuote = decisionSnapshot.latestQuotes[symbol]
      if (plan === undefined || quote === undefined || originalQuote === undefined)
        return yield* Result.fail(new JevContractError({ message: `Jev target ${symbol} lacks execution pricing` }))
      const maximumAgeMs = jevEntryQuoteMaximumAgeMs(
        decision,
        quote.eventAt,
        pricingSnapshot.manifest.maximumQuoteAgeMs,
      )
      if (
        pricingSnapshot.manifest.purpose === IntradaySnapshotPurpose.EntryPricing &&
        !jevProtectiveQuoteIsFresh(quote, pricingSnapshot.manifest.observedAt, maximumAgeMs)
      )
        return yield* Result.fail(
          new JevAwaitingEvidence({
            message: `Jev target ${symbol} has no fresh execution quote`,
            readiness: DecisionReadinessReason.SnapshotStale,
          }),
        )
      const short = isShortExitPlan(plan)
      const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
      const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
      let ineligibleReason: string | null = null
      if (isIntradayAlpha) {
        // Bar-close-anchored limits execute against consolidated NBBO; ignore wide single-exchange IEX
        // spreads and only reject when both positive sides of the live quote cross the stop or target.
        const stopMicros = BigInt(plan.levels.stopPriceMicros)
        const targetMicros = BigInt(plan.levels.profitLimitPriceMicros)
        const twoSided = bid > 0n && ask > 0n
        if (twoSided && (short ? bid >= stopMicros && ask >= stopMicros : bid <= stopMicros && ask <= stopMicros)) {
          ineligibleReason = 'protective stop crossed'
        } else if (
          twoSided &&
          (short ? bid <= targetMicros && ask <= targetMicros : bid >= targetMicros && ask >= targetMicros)
        ) {
          ineligibleReason = 'profit target already reached'
        }
      } else if (tradeAnchoredDecisions[symbol] !== undefined) {
        if (quote.bidSize <= 0 || quote.askSize <= 0) {
          ineligibleReason = 'displayed size unavailable'
        } else {
          const stopMicros = BigInt(plan.levels.stopPriceMicros)
          const targetMicros = BigInt(plan.levels.profitLimitPriceMicros)
          if (short ? bid >= stopMicros && ask >= stopMicros : bid <= stopMicros && ask <= stopMicros) {
            ineligibleReason = 'protective stop crossed'
          } else if (short ? bid <= targetMicros && ask <= targetMicros : bid >= targetMicros && ask >= targetMicros) {
            ineligibleReason = 'profit target already reached'
          }
        }
      } else {
        const exclusion = yield* jevEntryQuoteExclusion(quote)
        const originalAsk = yield* priceNumberToMicros(originalQuote.askPrice, 'ask', 'UP')
        const withinCostBound =
          BigInt(quotePrices.askPriceMicros[symbol] ?? '0') <=
          jevMaximumEntryAskMicros(decision.evidence.observation.protocol, symbol, originalAsk)
        const requiresMarketableLimit = jevMarketForSymbol(symbol).market === MarketKind.Crypto
        ineligibleReason =
          exclusion ??
          (requiresMarketableLimit && !withinCostBound
            ? 'entry cost price ceiling'
            : (short ? ask >= BigInt(plan.levels.stopPriceMicros) : bid <= BigInt(plan.levels.stopPriceMicros))
              ? 'protective stop crossed'
              : (
                    short
                      ? ask <= BigInt(plan.levels.profitLimitPriceMicros)
                      : bid >= BigInt(plan.levels.profitLimitPriceMicros)
                  )
                ? 'profit target already reached'
                : null)
      }
      if (
        ineligibleReason === null &&
        (isJevProtocolV58(protocol) || (isJevProtocolV59(protocol) && tradeAnchoredDecisions[symbol] === undefined))
      ) {
        const original = short
          ? yield* priceNumberToMicros(originalQuote.bidPrice, 'bid', 'DOWN')
          : yield* priceNumberToMicros(originalQuote.askPrice, 'ask', 'UP')
        const current = BigInt((short ? quotePrices.bidPriceMicros : quotePrices.askPriceMicros)[symbol]!)
        const adverse = short ? original - current : current - original
        if (adverse * 10_000n > original * BigInt(protocol.maximumEntryQuoteDriftBps))
          ineligibleReason = 'Xenon entry quote drift'
      }
      if (ineligibleReason !== null)
        return yield* Result.fail(
          new JevAwaitingEvidence({
            message: `Jev target ${symbol} no longer has an eligible execution quote: ${ineligibleReason}`,
            readiness: DecisionReadinessReason.NoEligibleCandidate,
          }),
        )
      entryQuotes[symbol] = {
        eventAt: quote.eventAt,
        maximumAgeMs,
      }
    }
    const dedicated = pricingSnapshot.manifest.purpose === IntradaySnapshotPurpose.EntryPricing
    return {
      decision,
      entryQuotes,
      priceMicros: quotePrices.askPriceMicros,
      ...quotePrices,
      maximumBuyQuantityAtoms,
      maximumSellQuantityAtoms,
      planningTargetWeights,
      ...(useTradeAnchored && Object.keys(tradeAnchoredDecisions).length > 0
        ? { tradeAnchoredDecisions: Object.freeze(tradeAnchoredDecisions) }
        : {}),
      ...(riskParityDecisions === undefined ? {} : { riskParityDecisions }),
      ...(dedicated
        ? {
            decisionMarketData: yield* executionMarketDataBinding(decisionSnapshot),
            executionMarketDataRows: {
              ...(yield* persistIntradayRecordRows(pricingSnapshot)),
              ...(Object.keys(pricingBuckets).length === 0 ? {} : { trailing5sTradeBuckets: pricingBuckets }),
            },
          }
        : {}),
      executionMarketData: yield* executionMarketDataBinding(pricingSnapshot),
    }
  })

export interface JevEntryEvidenceShadowSymbolComparison {
  readonly symbol: string
  readonly applicable: boolean
  readonly originatingSignalMinute: number | null
  readonly evaluation: JevEntryEvidenceDriftEvaluation | null
}

export interface JevEntryEvidenceShadowComparison {
  readonly schemaVersion: typeof JEV_ENTRY_EVIDENCE_SHADOW_COMPARISON_SCHEMA_VERSION
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly candidateId: JevEntryEvidenceShadowCandidate['candidateId']
  readonly candidatePolicyHash: string
  readonly controlProtocolSchemaVersion: ProtectedEntryTarget['evidence']['observation']['protocol']['schemaVersion']
  readonly controlOutcome: 'ADMITTED' | 'REJECTED'
  readonly shadowOutcome: 'ADMITTED' | 'REJECTED'
  readonly diverged: boolean
  readonly controlRejectionReason: string | null
  readonly shadowRejectionKind: JevEntryEvidenceDriftFailureKind | null
  readonly shadowRejectionReason: string | null
  readonly shadowRejectedSymbol: string | null
  readonly symbols: readonly JevEntryEvidenceShadowSymbolComparison[]
  readonly contentHash: string
}

export interface JevEntryEvidenceShadowComparisonResult {
  readonly control: ReturnType<typeof compileJevEntry>
  readonly comparison: JevEntryEvidenceShadowComparison
}

const sealShadowComparison = (
  material: Omit<JevEntryEvidenceShadowComparison, 'contentHash'>,
): Result.Result<JevEntryEvidenceShadowComparison, JevContractError> =>
  canonicalHashV1Result(material).pipe(
    Result.map((contentHash) => ({ ...material, contentHash })),
    Result.mapError(
      (cause) => new JevContractError({ message: 'Failed to hash entry evidence shadow comparison', cause }),
    ),
  )

/**
 * Paired shadow-only comparison running unmodified `compileJevEntry` alongside an explicit,
 * canonical-hashed opt-in evidence-drift shadow candidate. Shadow rejections never mutate
 * control admission, and control rejections stay monotonically rejected in shadow.
 */
export const compareJevEntryWithEvidenceShadow = (
  decision: ProtectedEntryTarget,
  decisionSnapshot: StrategyMarketSnapshot,
  pricingSnapshot: StrategyMarketSnapshot,
  candidate: JevEntryEvidenceShadowCandidate,
): Result.Result<JevEntryEvidenceShadowComparisonResult, JevContractError> =>
  Result.gen(function* () {
    const verifiedCandidate = yield* verifyJevEntryEvidenceShadowCandidate(candidate)
    const protocol = decision.evidence.observation.protocol
    const isIntradayAlpha = isIntradayAlphaTarget(decision)
    if (verifiedCandidate.targetScope === 'v59_xenon' && (isIntradayAlpha || !isJevProtocolV59(protocol))) {
      return yield* Result.fail(
        new JevContractError({
          message: `Shadow candidate ${verifiedCandidate.candidateId} requires a non-alpha bayn.jev.protocol.v59 target`,
        }),
      )
    }
    if (
      verifiedCandidate.targetScope === 'composite_non_xenon' &&
      (isIntradayAlpha || isJevProtocolV58(protocol) || isJevProtocolV59(protocol))
    ) {
      return yield* Result.fail(
        new JevContractError({
          message: `Shadow candidate ${verifiedCandidate.candidateId} requires a non-Xenon composite target`,
        }),
      )
    }

    const control = compileJevEntry(decision, decisionSnapshot, pricingSnapshot)
    if (Result.isFailure(control)) {
      if (control.failure instanceof JevContractError) {
        return yield* Result.fail(control.failure)
      }
      if (!(control.failure instanceof JevAwaitingEvidence)) {
        return yield* Result.fail(
          new JevContractError({ message: 'Control entry compilation failed', cause: control.failure }),
        )
      }
      const comparison = yield* sealShadowComparison({
        schemaVersion: JEV_ENTRY_EVIDENCE_SHADOW_COMPARISON_SCHEMA_VERSION,
        mode: 'shadow',
        grantsLiveCapitalAuthority: false,
        candidateId: verifiedCandidate.candidateId,
        candidatePolicyHash: verifiedCandidate.policyHash,
        controlProtocolSchemaVersion: protocol.schemaVersion,
        controlOutcome: 'REJECTED',
        shadowOutcome: 'REJECTED',
        diverged: false,
        controlRejectionReason: control.failure.message,
        shadowRejectionKind: null,
        shadowRejectionReason: control.failure.message,
        shadowRejectedSymbol: null,
        symbols: [],
      })
      return { control, comparison }
    }

    const symbols = [...decision.selectedSymbols].sort()
    const symbolComparisons: JevEntryEvidenceShadowSymbolComparison[] = []
    let shadowRejectedSymbol: string | null = null
    let shadowRejectionKind: JevEntryEvidenceDriftFailureKind | null = null
    let shadowRejectionReason: string | null = null

    for (const symbol of symbols) {
      const plan = decision.exitPolicy.plans[symbol]
      const originalQuote = decisionSnapshot.latestQuotes[symbol]
      const quote = pricingSnapshot.latestQuotes[symbol]
      if (plan === undefined || originalQuote === undefined || quote === undefined) {
        return yield* Result.fail(
          new JevContractError({ message: `Jev shadow comparison target ${symbol} lacks execution pricing` }),
        )
      }
      const short = isShortExitPlan(plan)
      let originatingSignalMinute: number | null = null
      let evaluation: JevEntryEvidenceDriftEvaluation

      if (verifiedCandidate.targetScope === 'v59_xenon') {
        const tradePolicy = tradeAnchoredEntryPolicyForProtocol(protocol)
        const observationTradeMicros = yield* latestFreshTradeMicros(
          decisionSnapshot.trades,
          symbol,
          decisionSnapshot.manifest.observedAt,
          tradePolicy.maximumTradeAgeMs,
        )
        const anchoredMicros = control.success.tradeAnchoredDecisions?.[symbol]?.anchorPriceMicros
        const pricingAnchorMicros =
          anchoredMicros !== undefined && anchoredMicros !== null
            ? BigInt(anchoredMicros)
            : yield* latestFreshTradeMicros(
                pricingSnapshot.trades,
                symbol,
                pricingSnapshot.manifest.observedAt,
                tradePolicy.maximumTradeAgeMs,
              )
        const isP2Mid = isXenonMiddayContinuationPlan(plan)
        const signalBar =
          isP2Mid && verifiedCandidate.enforceOriginatingSignalBarReversal
            ? (() => {
                const startMs = Date.parse(decisionSnapshot.manifest.rangeStartAt)
                const endMs = Date.parse(decisionSnapshot.manifest.rangeEndAt)
                const session = isContinuousMarket(decisionSnapshot.manifest.calendar)
                  ? undefined
                  : regularEquitySessions(decisionSnapshot.manifest.calendar).find(
                      (day) => day.date === decisionSnapshot.manifest.sessionDate,
                    )
                const openMs = session === undefined ? startMs : Date.parse(session.openAt)
                const totalMinutes = session === undefined ? undefined : (Date.parse(session.closeAt) - openMs) / 60_000
                const minute = (endMs - openMs) / 60_000 - 1
                const originatingMinute = Number.isInteger(minute)
                  ? originatingXenonDecisionMinute(minute, 2, protocol, totalMinutes)
                  : null
                originatingSignalMinute = originatingMinute
                const expectedBarMs = originatingMinute === null ? endMs - 60_000 : openMs + originatingMinute * 60_000
                return decisionSnapshot.bars.find(
                  (entry) => entry.symbol === symbol && entry.final && Date.parse(entry.eventAt) === expectedBarMs,
                )
              })()
            : undefined
        const signalBarCloseMicros =
          signalBar !== undefined && Number.isFinite(signalBar.close) && signalBar.close > 0
            ? yield* priceNumberToMicros(signalBar.close, `bar close for ${symbol}`, 'NEAREST').pipe(
                Result.mapError(
                  (cause) =>
                    new JevContractError({ message: `Shadow signal bar close for ${symbol} is invalid`, cause }),
                ),
              )
            : undefined
        evaluation = yield* evaluateJevEntryEvidenceDrift({
          short,
          maximumChaseDriftBps: verifiedCandidate.enforceSpreadImmuneChase
            ? verifiedCandidate.maximumChaseDriftBps
            : null,
          maximumReversalDriftBps: isP2Mid ? verifiedCandidate.maximumReversalDriftBps : null,
          observationQuote: originalQuote,
          pricingQuote: quote,
          maximumTightQuoteSpreadBps: verifiedCandidate.maximumTightQuoteSpreadBps,
          ...(observationTradeMicros === undefined ? {} : { observationTradeMicros }),
          ...(pricingAnchorMicros === undefined ? {} : { pricingAnchorMicros }),
          ...(signalBarCloseMicros === undefined ? {} : { signalBarCloseMicros }),
        })
      } else {
        evaluation = yield* evaluateJevEntryEvidenceDrift({
          short,
          maximumChaseDriftBps: verifiedCandidate.maximumChaseDriftBps,
          maximumReversalDriftBps: verifiedCandidate.maximumReversalDriftBps,
          observationQuote: originalQuote,
          pricingQuote: quote,
          maximumTightQuoteSpreadBps: verifiedCandidate.maximumTightQuoteSpreadBps,
        })
      }

      symbolComparisons.push({
        symbol,
        applicable: true,
        originatingSignalMinute,
        evaluation,
      })
      if (!evaluation.valid && shadowRejectedSymbol === null) {
        shadowRejectedSymbol = symbol
        shadowRejectionKind = evaluation.kind
        shadowRejectionReason = evaluation.reason
      }
    }

    const comparison = yield* sealShadowComparison({
      schemaVersion: JEV_ENTRY_EVIDENCE_SHADOW_COMPARISON_SCHEMA_VERSION,
      mode: 'shadow',
      grantsLiveCapitalAuthority: false,
      candidateId: verifiedCandidate.candidateId,
      candidatePolicyHash: verifiedCandidate.policyHash,
      controlProtocolSchemaVersion: protocol.schemaVersion,
      controlOutcome: 'ADMITTED',
      shadowOutcome: shadowRejectedSymbol === null ? 'ADMITTED' : 'REJECTED',
      diverged: shadowRejectedSymbol !== null,
      controlRejectionReason: null,
      shadowRejectionKind,
      shadowRejectionReason,
      shadowRejectedSymbol,
      symbols: symbolComparisons,
    })
    return { control, comparison }
  })

type JevPositionManagement =
  | { readonly _tag: 'Exit'; readonly target: JevExitTarget }
  | { readonly _tag: 'Wait'; readonly details: CycleWaitingDetails }

const positionExitResult = (target: JevExitTarget): JevPositionManagement => ({
  _tag: 'Exit',
  target,
})

const positionWaitResult = (details: CycleWaitingDetails): JevPositionManagement => ({
  _tag: 'Wait',
  details,
})

const awaitPositionEvidence = (readiness: DecisionReadiness): JevPositionManagement => positionWaitResult({ readiness })

export const jevSymbolBarsQuery = (
  cycle: Pick<AutonomousCycle, 'identity' | 'window'>,
  protocol: JevProtocol,
  calendar: MarketHours,
  observedAt: string,
  symbol: string,
): Result.Result<IntradaySnapshotQuery, JevContractError | JevAwaitingEvidence> => {
  const regularSession = isContinuousMarket(calendar)
    ? undefined
    : regularEquitySessions(calendar).find((entry) => entry.date === cycle.identity.executionSessionDate)
  const observedMs = Date.parse(observedAt)
  const end = Math.floor(observedMs / 60_000) * 60_000
  if (
    regularSession === undefined ||
    outsideEquitySession(cycle, calendar) ||
    !protocol.candidateSymbols.includes(symbol)
  )
    return Result.fail(
      new JevContractError({ message: 'Symbol bars query requires a regular equity session candidate symbol' }),
    )
  const regularOpenMs = Date.parse(regularSession.openAt)
  if (end <= regularOpenMs || observedMs < end)
    return Result.fail(
      new JevAwaitingEvidence({
        message: 'Symbol bars query awaits the first completed post-open minute',
        readiness: DecisionReadinessReason.LookbackWarmup,
        availableAt: utcInstantFromEpochMillis(Math.max(regularOpenMs + 60_000, end)),
      }),
    )
  if (observedAt >= regularSession.closeAt)
    return Result.fail(new JevContractError({ message: 'Symbol bars query is past the regular session close' }))
  const expectedMarket = jevMarketForCycle(cycle)
  const market = protocol.marketProfiles.find((profile) => profile.market === expectedMarket.market) ?? expectedMarket
  return Result.succeed({
    sessionDate: cycle.identity.executionSessionDate,
    calendar,
    observedAt,
    purpose: IntradaySnapshotPurpose.BreadthRegime,
    rangeStartAt: regularSession.openAt,
    rangeEndAt: utcInstantFromEpochMillis(end),
    universeId: market.universeId,
    universeSymbolHash: market.universeSymbolHash,
    universe: market.universe,
    symbols: [symbol],
    feed: market.feed,
    delayClass: market.delayClass,
    sourceTopics: market.sourceTopics,
    maximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
    minimumWatermarkLagMs: 0,
  })
}

export const evaluateJevPositionManagement = (input: {
  readonly cycle: AutonomousCycle
  readonly entryDecisionHash: string
  readonly authorityGenerationHash: string
  readonly protocol: JevProtocol
  readonly calendar: MarketHours
  readonly brokerState: ReconciledBrokerState
  readonly marketData: IntradayMarketDataService
  readonly symbol?: string
  readonly featureFlags?: BaynExitFeatureFlags
  readonly brokerEnvironment?: BrokerEnvironment
}) =>
  Effect.gen(function* () {
    const store = yield* JevPositionStore
    const portfolio = yield* store.read({
      cycleId: input.cycle.identity.cycleId,
      entryDecisionHash: input.entryDecisionHash,
      brokerState: input.brokerState,
    })
    const observedAt = yield* currentUtcInstant
    const evidence: Omit<JevExitEvidence, 'trigger'> = {
      cycleId: input.cycle.identity.cycleId,
      sessionDate: input.cycle.identity.executionSessionDate,
      protocol: input.protocol,
      portfolio,
      observedAt,
      ...(input.symbol === undefined ? {} : { symbol: input.symbol }),
    }
    if (portfolio.exitRequestedAt !== null) {
      const target = yield* Effect.fromResult(
        decideJevExit({ ...evidence, trigger: { reason: JevExitReason.ProtectionReleased } }),
      )
      return positionExitResult(target)
    }
    const position =
      input.symbol === undefined
        ? (portfolio.brokerState.positions.find(
            (entry) => BigInt(entry.quantityAtoms) !== 0n && entry.symbol in portfolio.exitPolicy.plans,
          ) ?? portfolio.brokerState.positions.find(({ quantityAtoms }) => BigInt(quantityAtoms) !== 0n))
        : portfolio.brokerState.positions.find(
            (entry) => entry.symbol === input.symbol && BigInt(entry.quantityAtoms) !== 0n,
          )
    const firstFill =
      position === undefined
        ? undefined
        : (portfolio.entryFills.find((fill) => fill.symbol === position.symbol) ?? portfolio.entryFills[0])
    if (firstFill === undefined || position === undefined)
      return yield* new JevContractError({ message: 'Managed position is missing its validated fill or cost basis' })
    const exitPlan = yield* Effect.fromResult(jevManagedExitPlan(portfolio, position.symbol))
    const baseSchedule = jevMaximumHoldSchedule(firstFill.occurredAt, exitPlan, input.protocol)
    const freshUntil = jevBrokerEvidenceFreshUntilMs(portfolio.brokerState)
    const directionalXenonPaperEligible =
      input.brokerEnvironment !== BrokerEnvironment.Live &&
      isXenonPaperFlagEligibleProtocol(input.protocol) &&
      'setup' in exitPlan.levels.source &&
      exitPlan.levels.source.setup === 'XENON_V2D' &&
      isXenonDirectionalWinnerHoldTag(exitPlan.levels.source.tag)
    let cachedExitFlags: ReturnType<typeof resolveEffectiveExitFeatureFlags> | undefined
    const loadExitFeatureFlags = Effect.suspend(() => {
      if (!directionalXenonPaperEligible) {
        return Effect.succeed(
          resolveEffectiveExitFeatureFlags(undefined, {
            protocol: input.protocol,
            ...(input.brokerEnvironment === undefined ? {} : { brokerEnvironment: input.brokerEnvironment }),
          }),
        )
      }
      if (cachedExitFlags !== undefined) return Effect.succeed(cachedExitFlags)
      const rawFlags: Effect.Effect<BaynExitFeatureFlags> =
        input.featureFlags !== undefined
          ? Effect.succeed(input.featureFlags)
          : readBaynFeatureFlagsSnapshot.pipe(Effect.catchCause(() => Effect.succeed(defaultBaynFeatureFlags)))
      return rawFlags.pipe(
        Effect.map((flags) => {
          cachedExitFlags = resolveEffectiveExitFeatureFlags(flags, {
            protocol: input.protocol,
            ...(input.brokerEnvironment === undefined ? {} : { brokerEnvironment: input.brokerEnvironment }),
          })
          return cachedExitFlags
        }),
      )
    })
    const winnerWindow = directionalXenonPaperEligible
      ? xenonWinnerHoldWindow(input.protocol, exitPlan, firstFill.occurredAt, input.calendar, evidence.sessionDate)
      : undefined
    let schedule: { readonly maximumHoldDueAt: string; readonly maximumHoldExitAt?: string } = baseSchedule
    let winnerHoldExtension: XenonWinnerHoldExtensionEvidence | undefined
    let activeEvidence: Omit<JevExitEvidence, 'trigger'> = evidence
    const observedMs = Date.parse(observedAt)
    if (
      winnerWindow !== undefined &&
      observedMs >= winnerWindow.nominalDeadlineMs &&
      observedMs < winnerWindow.flattenDueMs
    ) {
      const exitFlags = yield* loadExitFeatureFlags
      const extensionBudgetMs = Math.max(
        0,
        Math.min(input.protocol.maximumQuoteAgeMs, freshUntil - observedMs - 1, winnerWindow.flattenDueMs - observedMs),
      )
      if (exitFlags.xenonWinnerHoldExtension && extensionBudgetMs > 0) {
        const verifiedExtension = yield* Effect.gen(function* () {
          const barsQuery = yield* Effect.fromResult(
            jevSymbolBarsQuery(input.cycle, input.protocol, input.calendar, observedAt, position.symbol),
          )
          const barsSnapshot = yield* loadIntradaySnapshot(input.marketData, barsQuery)
          const check = yield* Effect.fromResult(
            evaluateXenonWinnerHoldFromSnapshot({
              protocol: input.protocol,
              plan: exitPlan,
              symbol: position.symbol,
              entryPriceMicros: BigInt(position.averageEntryPriceMicros),
              firstFillOccurredAt: firstFill.occurredAt,
              sessionDate: evidence.sessionDate,
              observedAt,
              snapshot: barsSnapshot,
            }),
          )
          if (!check.extended) return undefined
          const rows = yield* Effect.fromResult(persistIntradayRecordRows(barsSnapshot))
          const manifest: XenonWinnerHoldExtensionEvidence['manifest'] = { ...barsSnapshot.manifest }
          return {
            alreadyExtended: true as const,
            extendedMaximumHoldDueAt: check.window.flattenDueAt,
            manifest,
            rows,
          } satisfies XenonWinnerHoldExtensionEvidence
        }).pipe(
          Effect.timeoutOption(Duration.millis(extensionBudgetMs)),
          Effect.map((result) => (Option.isSome(result) ? result.value : undefined)),
          Effect.catchCause(() => Effect.void),
        )
        if (verifiedExtension !== undefined) {
          winnerHoldExtension = verifiedExtension
          schedule = winnerWindow.extendedSchedule
          activeEvidence = {
            ...evidence,
            exitFeatureFlags: exitFlags,
            winnerHoldExtension,
          }
        }
      }
    }
    const timing = { ...schedule, maximumHoldEvaluatedAt: evidence.observedAt }
    const exitAt = schedule.maximumHoldExitAt ?? schedule.maximumHoldDueAt

    const resolveMaximumHoldDue = (checkedAt: string) =>
      Effect.gen(function* () {
        const remainingMs = Date.parse(schedule.maximumHoldDueAt) - Date.parse(checkedAt)
        const brokerEvidenceFresh = Date.parse(checkedAt) < freshUntil
        yield* Effect.logInfo(remainingMs > 0 ? 'Jev timed exit window opened' : 'Jev holding deadline reached').pipe(
          Effect.annotateLogs({
            cycleId: input.cycle.identity.cycleId,
            ...timing,
            checkedAt,
            remainingBudgetMs: Math.max(0, remainingMs),
            deadlineOverrunMs: Math.max(0, -remainingMs),
            brokerEvidenceFreshUntil: utcInstantFromEpochMillis(freshUntil),
          }),
        )
        if (!brokerEvidenceFresh) {
          return positionWaitResult({
            waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION',
            ...timing,
          })
        }
        const target = yield* Effect.fromResult(
          decideJevExit({
            ...activeEvidence,
            ...(remainingMs > 0 && schedule.maximumHoldExitAt !== undefined
              ? { maximumHoldExitAt: schedule.maximumHoldExitAt }
              : {}),
            observedAt: checkedAt,
            trigger: { reason: JevExitReason.MaximumHold },
          }),
        )
        return positionExitResult(target)
      })

    if (observedAt >= exitAt) {
      return yield* resolveMaximumHoldDue(observedAt)
    }

    const timeToExitMs = Date.parse(exitAt) - Date.parse(observedAt)
    const pricingBudgetMs = Math.max(
      0,
      Math.min(timeToExitMs, input.protocol.maximumQuoteAgeMs, freshUntil - Date.parse(observedAt) - 1),
    )

    type EvaluationOutcome =
      | { readonly kind: 'Exit'; readonly target: JevExitTarget }
      | { readonly kind: 'Held'; readonly positionHold: JevPositionHold }
      | { readonly kind: 'SnapshotStale'; readonly readiness: DecisionReadiness }

    const evaluation: EvaluationOutcome = yield* Effect.gen(function* () {
      const checkpoint = xenonExitCheckpoint(
        input.protocol,
        exitPlan,
        input.calendar,
        evidence.sessionDate,
        observedAt,
        portfolio,
        winnerHoldExtension !== undefined ? { winnerHoldExtended: true } : undefined,
      )
      const regimePolicy = intradayRegimePolicyForProtocol(input.protocol)
      const tryBasketExit = (allowRegimeFlip: boolean) =>
        Effect.gen(function* () {
          const allowXenonRebalance = checkpoint === JevExitReason.XenonRebalance
          if (
            (!allowXenonRebalance && (!allowRegimeFlip || regimePolicy === undefined)) ||
            isContinuousMarket(input.calendar)
          )
            return undefined
          const regularSession = regularEquitySessions(input.calendar).find(
            (entry) => entry.date === input.cycle.identity.executionSessionDate,
          )
          const minuteEndMs = Math.floor(Date.parse(observedAt) / 60_000) * 60_000
          if (
            regularSession === undefined ||
            minuteEndMs <= Date.parse(firstFill.occurredAt) ||
            (regimePolicy !== undefined &&
              minuteEndMs < Date.parse(regularSession.openAt) + regimePolicy.minimumWarmupMinutes * 60_000) ||
            observedAt >= regularSession.closeAt
          )
            return undefined
          const breadthSnapshot = yield* Effect.gen(function* () {
            const breadthQuery = yield* Effect.fromResult(
              jevBreadthRegimeQuery(input.cycle, input.protocol, input.calendar, observedAt),
            )
            return yield* loadIntradaySnapshot(input.marketData, breadthQuery)
          }).pipe(
            Effect.catch((cause) =>
              cause instanceof JevAwaitingEvidence || ('cause' in cause && isIntradaySnapshotPending(cause.cause))
                ? Effect.void
                : Effect.fail(cause),
            ),
          )
          if (breadthSnapshot === undefined) return undefined
          const basketReason = yield* Effect.fromResult(
            jevBasketExitReason(input.protocol, exitPlan, portfolio, breadthSnapshot),
          )
          if (basketReason === undefined) return undefined
          if (basketReason === JevExitReason.RegimeFlipExit && !allowRegimeFlip) return undefined
          return yield* Effect.fromResult(
            decideJevExit({
              ...activeEvidence,
              trigger: {
                reason: basketReason,
                manifest: breadthSnapshot.manifest,
                rows: yield* Effect.fromResult(persistIntradayRecordRows(breadthSnapshot)),
              },
            }),
          )
        })

      const pricingResult = yield* Effect.result(
        Effect.gen(function* () {
          const pricingQuery = yield* Effect.fromResult(
            jevPricingQuery(
              input.cycle,
              input.protocol,
              input.calendar,
              observedAt,
              [position.symbol],
              IntradaySnapshotPurpose.Liquidation,
            ),
          )
          const pricing = yield* loadIntradaySnapshot(input.marketData, pricingQuery)
          const quote = pricing.latestQuotes[position.symbol]
          if (quote === undefined || !jevProtectiveQuoteIsFresh(quote, observedAt, input.protocol.maximumQuoteAgeMs))
            return yield* new JevAwaitingEvidence({
              message: 'Held position has no verified current quote',
              readiness: DecisionReadinessReason.SnapshotStale,
            })
          const short = isShortExitPlan(exitPlan)
          const bid = yield* Effect.fromResult(
            priceNumberToMicros(short ? quote.askPrice : quote.bidPrice, short ? 'ask' : 'bid', short ? 'UP' : 'DOWN'),
          )
          if (short ? quote.askSize <= 0 : quote.bidSize <= 0)
            return yield* new JevAwaitingEvidence({
              message: 'Held position has no executable bid quantity',
              readiness: DecisionReadinessReason.SnapshotStale,
            })
          return { pricing, quote, bid }
        }),
      )
      if (Result.isFailure(pricingResult)) {
        const cause = pricingResult.failure
        if (
          checkpoint === JevExitReason.XenonRebalance &&
          (cause instanceof JevAwaitingEvidence ||
            (cause._tag === 'OperationalError' && isIntradaySnapshotPending(cause.cause)))
        ) {
          // Only Xenon rebalance (never RegimeFlipExit) may bypass a stale quote via breadth bars.
          const basketExit = yield* tryBasketExit(false)
          if (basketExit !== undefined) {
            return { kind: 'Exit', target: basketExit } satisfies EvaluationOutcome
          }
        }
        return yield* Effect.fail(cause)
      }
      const { pricing, quote, bid } = pricingResult.success
      const stopped = jevProtectiveStopCrossed(bid, exitPlan.levels, portfolio)
      const reason = stopped
        ? JevExitReason.ProtectiveStop
        : (yield* Effect.fromResult(jevProfitTargetCrossed(portfolio, bid, position.symbol)))
          ? JevExitReason.ProfitTarget
          : checkpoint === JevExitReason.XenonPhaseClose || checkpoint === JevExitReason.XenonUnmatchedOpening
            ? checkpoint
            : undefined
      if (reason === undefined) {
        const basketExit = yield* tryBasketExit(true)
        if (basketExit !== undefined) {
          return { kind: 'Exit', target: basketExit } satisfies EvaluationOutcome
        }
        const completedHoldMinutes = Math.floor(
          (Math.floor(Date.parse(observedAt) / 60_000) * 60_000 - Date.parse(firstFill.occurredAt)) / 60_000,
        )
        if (
          directionalXenonPaperEligible &&
          !isContinuousMarket(input.calendar) &&
          completedHoldMinutes >= xenonMatureGivebackPolicy.minimumHoldMinutes
        ) {
          const exitFlags = yield* loadExitFeatureFlags
          if (exitFlags.xenonMatureGivebackExit) {
            const givebackSnapshot = yield* Effect.gen(function* () {
              const breadthQuery = yield* Effect.fromResult(
                jevBreadthRegimeQuery(input.cycle, input.protocol, input.calendar, observedAt),
              )
              return yield* loadIntradaySnapshot(input.marketData, breadthQuery)
            }).pipe(
              Effect.catch((cause) =>
                cause instanceof JevAwaitingEvidence || cause._tag === 'OperationalError'
                  ? Effect.void
                  : Effect.fail(cause),
              ),
            )
            if (givebackSnapshot !== undefined) {
              const givebackCrossed = yield* Effect.fromResult(
                xenonMatureGivebackCrossed({
                  protocol: input.protocol,
                  plan: exitPlan,
                  portfolio,
                  snapshot: givebackSnapshot,
                  observedAt,
                  featureFlags: exitFlags,
                }),
              )
              if (givebackCrossed) {
                const givebackTarget = yield* Effect.fromResult(
                  decideJevExit({
                    ...activeEvidence,
                    exitFeatureFlags: exitFlags,
                    trigger: {
                      reason: JevExitReason.XenonMatureGiveback,
                      manifest: givebackSnapshot.manifest,
                      rows: yield* Effect.fromResult(persistIntradayRecordRows(givebackSnapshot)),
                    },
                  }),
                )
                return { kind: 'Exit', target: givebackTarget } satisfies EvaluationOutcome
              }
            }
          }
        }
        const positionHold = yield* Effect.fromResult(
          decideJevPositionHold({
            ...activeEvidence,
            ...(schedule.maximumHoldExitAt !== undefined && timeToExitMs < input.protocol.maximumQuoteAgeMs
              ? { maximumHoldExitAt: schedule.maximumHoldExitAt }
              : {}),
            authorityGenerationHash: input.authorityGenerationHash,
            source: {
              manifest: pricing.manifest,
              rows: yield* Effect.fromResult(persistIntradayRecordRows(pricing)),
            },
          }),
        )
        return { kind: 'Held', positionHold } satisfies EvaluationOutcome
      }
      const target = yield* Effect.fromResult(
        decideJevExit({
          ...activeEvidence,
          trigger: {
            reason,
            manifest: pricing.manifest,
            rows: yield* Effect.fromResult(persistIntradayRecordRows(pricing)),
          },
        }),
      )
      yield* Effect.logInfo('Entry-bound position exit').pipe(
        Effect.annotateLogs({
          ...jevProtectiveQuoteDiagnostics(quote, jevMarketForSymbol(quote.symbol).maximumEntrySpreadBps),
          cycleId: input.cycle.identity.cycleId,
          reason,
          observedAt,
        }),
      )
      return { kind: 'Exit', target } satisfies EvaluationOutcome
    }).pipe(
      Effect.timeoutOption(Duration.millis(pricingBudgetMs)),
      Effect.flatMap((result) =>
        Option.isSome(result)
          ? Effect.succeed(result.value)
          : Effect.fail(
              new JevAwaitingEvidence({
                message: 'Position pricing exhausted its validity window; retry with current position evidence',
                readiness: DecisionReadinessReason.SnapshotUnavailable,
              }),
            ),
      ),
      Effect.catchTags({
        JevAwaitingEvidence: (cause) =>
          Effect.succeed<EvaluationOutcome>({
            kind: 'SnapshotStale',
            readiness: {
              reason: cause.readiness,
              message: cause.message,
              ...(cause.availableAt === undefined ? {} : { availableAt: cause.availableAt }),
            },
          }),
        OperationalError: (cause) =>
          isIntradaySnapshotPending(cause.cause)
            ? Effect.succeed<EvaluationOutcome>({
                kind: 'SnapshotStale',
                readiness: snapshotReadiness(cause.cause),
              })
            : cause.retryable
              ? Effect.succeed<EvaluationOutcome>({
                  kind: 'SnapshotStale',
                  readiness: {
                    reason: DecisionReadinessReason.SnapshotUnavailable,
                    message: cause.message,
                  },
                })
              : Effect.fail(cause),
      }),
    )

    const checkedAt = yield* currentUtcInstant
    if (checkedAt >= exitAt) {
      return yield* resolveMaximumHoldDue(checkedAt)
    }

    switch (evaluation.kind) {
      case 'Exit':
        return positionExitResult(evaluation.target)
      case 'SnapshotStale': {
        const wait = awaitPositionEvidence(evaluation.readiness)
        return wait._tag === 'Wait' ? positionWaitResult({ ...wait.details, ...timing }) : wait
      }
      case 'Held':
        return positionWaitResult({
          waitReason: 'JEV_POSITION_HELD',
          positionHold: evaluation.positionHold,
          ...timing,
        })
    }
  })
