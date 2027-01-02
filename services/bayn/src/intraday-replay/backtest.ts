import { registeredReplayInferenceTariff, registeredStrategyReplayInferenceTariff } from './inference-costs'
import { InferenceRateCardSchema } from '../inference-costs'
import { ReplayInstrumentsSchema } from './execution-core'
import { currentEquityMarketProfile as equityMarketProfile } from '../jev/markets'
import { alpacaRestReplayReceiptVersion } from '../market-data/alpaca-history/model'
import {
  defaultJevProtocolDocument,
  JevProtocolSchema,
  sourceJevProtocolDocument,
  type JevProtocol,
} from '../jev/protocol'
import { jevInstructions } from '../jev/instructions'
import { retainedBoxEntryInstructions } from '../jev/retained-entry-instructions'
import { hasCompositeEntryProtocol } from '../jev/protocol-features'
import { jevProtocolExecutionRiskEnvelope } from '../jev/protocol-registry'
import { decodeJevBatchPlan, decodeJevBatchResult } from '../jev/batch'
import { ReplayEntrySizingControlSchema } from '../target-planner/entry-sizing-control'
import { ReplayFreshAnchorControlSchema } from '../target-planner/fresh-anchor-control'
import { readReplayFreshAnchorReportEvidence } from './fresh-anchor-witness'
import type { ReplayBrokerEvidenceConfig } from './broker-checkpoint'

import { OperationDeadlineClock, operationTimeoutOrElse } from '../operation-timeout'
import { accountTradingDate, utcInstantFromEpochMillis } from '../time'
import { PgClient } from '@effect/sql-pg'
import { Clock, Effect, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { AssetClass, MarketCalendarResponseSchema, RetainedAssetResponseSchema } from '../broker/alpaca/model'
import { alpacaOrderTypeToContract } from '../broker/alpaca/wire-adapters'
import { normalizeMarketCalendarResult, normalizeRetainedAssetResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { EmbeddedBuildMetadataSchema, embeddedBuildMetadata } from '../build'
import { BrokerAccess, ExecutionStrategyIdentitySchema, noCapitalAuthority } from '../execution/authority'
import { resolveExecutionRiskPolicy, strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { researchCapitalGrantGenerationFromRow } from '../db/execution-store/authority-shared'
import { decodeAuthorityGenerationRows } from '../execution/store-rows'
import { readSystemDecisionAdmissions, readSystemMutationEvidence } from '../system-assessment/capture-queries'
import { readSystemProtectionIntents } from '../system-assessment/execution-capture'
import { causeSummary } from '../broker/alpaca-mutations/model'
import { makeRuntimeProvenanceResult } from '../contracts'
import { canonicalHashV1Result } from '../hash'
import {
  ImageDigestSchema,
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '../schemas'
import {
  activeStrategyBehaviorHash,
  loadActiveStrategyProtocol,
  loadPureEtfPolicy,
  loadSharedJevProtocol,
  makeJevStrategyRuntime,
  resolveInstalledJevProtocolByHash,
} from '../strategy'
import { makeEntryAblationRuntime, makeIntradayAlphaRuntime, makeRepeatedMomentumRuntime } from './strategy'
import { makeEntryAblationPolicy } from '../jev/entry-ablation-policy'
import { JevResearchPolicy } from '../jev/acceptance'
import { reproduceJevCandidateObservation } from '../jev/observation'
import { makeRepeatedMomentumPolicy } from '../strategy/repeated-momentum/policy'
import { NativeReplayPolicySchema, nativeReplayPolicyIdentity, nativeReplayStrategyIdentity } from './native-policy'
import {
  isAlphaBinding,
  ResearchStrategyBindingSchema,
  ResearchStrategyEngine,
  researchStrategyInferenceModels,
  validateResearchStrategyBinding,
  makeResearchStrategyBinding,
} from '../system-assessment/strategy-binding'
import { prepareReplayAlphaBaselineSources, selectReplayAlphaBaselineSource } from './alpha-baseline'
import { prepareReplayAlphaBaselinePreparations, selectReplayAlphaBaselinePreparation } from './alpha-prepared-baseline'
import { prepareModeledReplayAlphaBaselines, selectModeledReplayAlphaBaseline } from './alpha-modeled-baseline'
import { AnyReplayAlphaBaselineUseSchema, type AnyReplayAlphaBaselineUse } from './alpha-baseline-use'
import { AlphaBaselineSourceSchema } from '../system-assessment/alpha-observation-witness'
import { PreparedAlphaBaselineSourceSchema } from '../system-assessment/alpha-baseline-witness'
import {
  PreparedReplayAlphaObservationSchema,
  ModeledReplayAlphaObservationSchema,
  ReplayAlphaObservationSchema,
  verifyPreparedReplayAlphaEvidence,
  verifyReplayAlphaEvidence,
  verifyModeledReplayAlphaEvidence,
  type ReplayAlphaBaselineGap,
} from './alpha-report'
import {
  IntradayAlphaObservationSchema,
  reproduceIntradayAlphaObservation,
} from '../strategy/intraday-alpha/observation'
import { JevClient } from '../jev/client'
import {
  makeReplayInferenceBudget,
  momentumReplayProviders,
  makeReplayInferenceTiming,
  type ReplayInferenceCall,
  type ReplayInferenceProviders,
} from './inference-timing'
import {
  makeRecordedInferenceProviders,
  ReplayInferenceRecordingSchema,
  validateReplayInferenceRecording,
} from './recorded-inference'
import { calculateReplayInferenceCosts } from './inference-costs'
import {
  BacktestSourceManifestSchema,
  openBacktestSource,
  ReplaySourceFailure,
  validateBacktestSourceManifest,
  validateBacktestSourceCuts,
  type BacktestSourceReceipt,
} from './source'
import { makeSimulatedExecutionClock } from './clock'
import {
  makeReplayBroker,
  ReplayBrokerFailure,
  replayBrokerNotificationHash,
  summarizeReplayBrokerState,
  type ReplayBrokerPassState,
  type ReplayOrder,
  type ReplayValuationEvidence,
} from './broker'
import type { CycleRunResult } from '../cycle/runner/model'
import { makeReplayExecutionRuntime } from './runtime'
import type { ResearchAlphaBaselineSource } from './decision-builder'
import { makeReplayTimeline, driveReplaySession, makeStreamingReplaySession } from './session'
import { EquityExecutionTapeReferenceSchema, type EquityExecutionTape } from './equity-execution-tape'
import type { RuntimeConfig } from '../config/model'
import type { RecordAutonomousCyclePass } from '../app'
import { operationalError, type OperationalError } from '../errors'
import { postgresMigrations } from '../db/postgres-migrations'
import { OrderType, ReconciliationStatus } from '../execution/contracts'
import type { ReconciliationMetrics } from '../reconciliation/broker-model'
import { decodeExecutionDecisionDocument } from '../shadow-decision-contract'
import { decodeExecutionCycleClosureResult } from '../db/execution-cycle-closure'
import { observedQuoteAt } from '../market-data/streaming/projection'
import {
  bindLatencyReplayInput,
  prepareSystemLatencyReplay,
  SystemLatencyReplaySchema,
} from '../system-assessment/latency-replay'
import { compareCodePoint } from '../compare'

export enum BacktestIssue {
  CycleFailure = 'cycle-failure',
  InexactAccounting = 'inexact-accounting',
  UnresolvedMutation = 'unresolved-mutation',
  UnclosedPosition = 'unclosed-position',
  UnclosedOrder = 'unclosed-order',
  MissingValuation = 'missing-valuation',
  MissingDecisionData = 'missing-decision-data',
  MissingCausalAlphaBaseline = 'missing-causal-alpha-baseline',
  MissingEquityStopEvidence = 'missing-equity-stop-evidence',
  UnresolvedModelCost = 'unresolved-model-cost',
  UnresolvedExecutionCost = 'unresolved-execution-cost',
  UnresolvedDataCost = 'unresolved-data-cost',
  UnreleasedLatencyBatch = 'unreleased-latency-batch',
  UnreleasedLatencyObservation = 'unreleased-latency-observation',
}

export const equityStopEvidenceIssues = (
  orders: readonly { readonly order: Pick<ReplayOrder, 'assetClass' | 'orderType' | 'firstArrivedAt'> }[],
  hasEquityExecutionTape: boolean,
  through?: string,
): BacktestIssue[] =>
  !hasEquityExecutionTape &&
  orders.some(
    ({ order }) =>
      order.assetClass === AssetClass.UsEquity &&
      alpacaOrderTypeToContract(order.orderType) === OrderType.StopLimit &&
      order.firstArrivedAt !== undefined &&
      (through === undefined || order.firstArrivedAt <= through),
  )
    ? [BacktestIssue.MissingEquityStopEvidence]
    : []

export const assessBacktestSession = (input: {
  readonly finalWindow: boolean
  readonly failedPassCount: number
  readonly unavailableDecisionPassCount: number
  readonly valuationFailureCount: number
  readonly reconciliation: {
    readonly status: ReconciliationStatus
    readonly metrics: ReconciliationMetrics
    readonly unknownOrderCount: number
    readonly unknownMutationCount: number
  }
  readonly remainingPositionCount: number
  readonly remainingOpenOrderCount: number
}) => {
  const issues: BacktestIssue[] = []
  const { status, metrics, unknownOrderCount, unknownMutationCount } = input.reconciliation
  if (input.unavailableDecisionPassCount > 0) issues.push(BacktestIssue.MissingDecisionData)
  if (input.failedPassCount > 0) issues.push(BacktestIssue.CycleFailure)
  if (input.valuationFailureCount > 0) issues.push(BacktestIssue.MissingValuation)
  if (
    status !== ReconciliationStatus.Exact ||
    !metrics.accountingExact ||
    metrics.discrepancyCount !== 0 ||
    metrics.cashDifferenceMicros !== '0' ||
    metrics.positionDifferenceMicros !== '0' ||
    metrics.equityDifferenceMicros !== '0'
  )
    issues.push(BacktestIssue.InexactAccounting)
  if (unknownOrderCount !== 0 || unknownMutationCount !== 0) issues.push(BacktestIssue.UnresolvedMutation)
  if (input.finalWindow && input.remainingPositionCount > 0) issues.push(BacktestIssue.UnclosedPosition)
  if (input.finalWindow && input.remainingOpenOrderCount > 0) issues.push(BacktestIssue.UnclosedOrder)
  return { completion: issues.length === 0 ? ('COMPLETE' as const) : ('INCOMPLETE' as const), issues }
}

const inferenceFields = {
  models: Schema.Struct({ jev: JevProtocolSchema.fields.model }),
  inputDefinition: Schema.Literal(defaultJevProtocolDocument.inputDefinition),
  costs: InferenceRateCardSchema,
  maximumCalls: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(1_000_000)),
}

export const RetainedReplayOpeningRiskSchema = Schema.Struct({
  accountId: StrictNonEmptyStringSchema,
  policyHash: Sha256Schema,
  evidenceSha256: Sha256Schema,
  observedAt: UtcInstantSchema,
  dayStartEquityMicros: PositiveMicrosSchema,
  postedCashFeesMicros: Schema.optionalKey(PositiveMicrosSchema),
  peakEquityMicros: PositiveMicrosSchema,
  dailyTradedNotionalMicros: Schema.Literal('0'),
})
export type RetainedReplayOpeningRisk = typeof RetainedReplayOpeningRiskSchema.Type

export const BacktestInputV11Schema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.backtest.v11'),
  policy: NativeReplayPolicySchema,
  latencyStress: Schema.NullOr(SystemLatencyReplaySchema),
  jevInstructionsHash: Sha256Schema,
  inference: Schema.Union([
    Schema.Struct({ ...inferenceFields, mode: Schema.Literal('measured-providers') }),
    Schema.Struct({
      ...inferenceFields,
      mode: Schema.Literal('retained-responses'),
      recordingHash: Sha256Schema,
      recording: ReplayInferenceRecordingSchema,
    }),
  ]),
  allocatedDataCostPerSessionMicros: Schema.NullOr(UnsignedMicrosSchema),
  replicate: StrictNonEmptyStringSchema,
  interval: Schema.Struct({ startAt: UtcInstantSchema, endAt: UtcInstantSchema }),
  source: BacktestSourceManifestSchema,
  equityExecutionTape: Schema.optionalKey(EquityExecutionTapeReferenceSchema),
  openingCashMicros: PositiveMicrosSchema,
  retainedOpeningRisk: Schema.optionalKey(RetainedReplayOpeningRiskSchema),
  entrySizingControl: Schema.optionalKey(ReplayEntrySizingControlSchema),
  freshAnchorControl: Schema.optionalKey(ReplayFreshAnchorControlSchema),
  fractionalTrading: Schema.Boolean,
  equityShortAccount: Schema.optionalKey(
    Schema.Struct({
      shortingEnabled: Schema.Boolean,
      noShorting: Schema.Boolean,
      observedAt: UtcInstantSchema,
      sourceHash: Sha256Schema,
      policy: Schema.Literals(['retained-as-of-session', 'counterfactual-current-account-eligibility']),
    }),
  ),
  calendar: MarketCalendarResponseSchema,
  assets: Schema.Array(RetainedAssetResponseSchema).check(Schema.isMinLength(1)),
  assetObservationAt: UtcInstantSchema,
  assetObservationPolicy: Schema.Literals(['retained-as-of-session', 'counterfactual-current-asset-eligibility']),
  build: Schema.Struct({ ...EmbeddedBuildMetadataSchema.fields, imageDigest: ImageDigestSchema }),
  assumptions: Schema.Struct({
    instruments: ReplayInstrumentsSchema,
    latencyMs: NonNegativeIntegerSchema,
    slippageBps: NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
    availableLiquidityPpm: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(1_000_000)),
    feeMultiplierPpm: PositiveIntegerSchema.check(Schema.isBetween({ minimum: 1_000_000, maximum: 10_000_000 })),
  }),
  cadence: Schema.Struct({
    pollIntervalMs: PositiveIntegerSchema,
    reconciliationIntervalMs: PositiveIntegerSchema,
    reconciliationPassTimeoutMs: PositiveIntegerSchema,
    reconciliationStaleThresholdMs: PositiveIntegerSchema,
  }),
})

export const BacktestInputV12Schema = Schema.Struct({
  ...BacktestInputV11Schema.fields,
  schemaVersion: Schema.Literal('bayn.backtest.v12'),
  strategyBinding: ResearchStrategyBindingSchema,
  alphaBaselineSources: Schema.Array(AlphaBaselineSourceSchema),
})
export const BacktestInputV13Schema = Schema.Struct({
  ...BacktestInputV11Schema.fields,
  schemaVersion: Schema.Literal('bayn.backtest.v13'),
  strategyBinding: ResearchStrategyBindingSchema,
  alphaBaselinePreparations: Schema.Array(PreparedAlphaBaselineSourceSchema),
  regularSessionReporting: Schema.optionalKey(Schema.Literal(true)),
})
const BacktestInputV14Schema = Schema.Struct({
  ...BacktestInputV11Schema.fields,
  schemaVersion: Schema.Literal('bayn.backtest.v14'),
  strategyBinding: ResearchStrategyBindingSchema,
  latencyStress: Schema.Null,
})
export const BacktestInputSchema = Schema.Union([
  BacktestInputV11Schema,
  BacktestInputV12Schema,
  BacktestInputV13Schema,
  BacktestInputV14Schema,
])

export const BacktestBuildEvidenceSchema = Schema.Struct({
  ...EmbeddedBuildMetadataSchema.fields,
  declaredImageDigest: ImageDigestSchema,
  imageDigestVerification: Schema.Literal('unverified-input'),
  executableStrategy: ExecutionStrategyIdentitySchema,
  sourceAndStrategyVerification: Schema.Literals(['configured', 'embedded']),
})

const { replicate: _replicate, jevInstructionsHash: _instructions, ...comparisonFields } = BacktestInputV11Schema.fields
const {
  replicate: _nativeReplicate,
  jevInstructionsHash: _nativeInstructions,
  ...nativeComparisonFields
} = BacktestInputV12Schema.fields
const {
  replicate: _preparedReplicate,
  jevInstructionsHash: _preparedInstructions,
  ...preparedComparisonFields
} = BacktestInputV13Schema.fields
const {
  replicate: _modeledReplicate,
  jevInstructionsHash: _modeledInstructions,
  ...modeledComparisonFields
} = BacktestInputV14Schema.fields
export const BacktestComparisonInputSchema = Schema.Union([
  Schema.Struct(comparisonFields),
  Schema.Struct(nativeComparisonFields),
  Schema.Struct(preparedComparisonFields),
  Schema.Struct(modeledComparisonFields),
])
export const backtestComparisonInput = (input: typeof BacktestInputSchema.Type) => {
  const { replicate: _replicate, jevInstructionsHash: _instructions, ...comparison } = input
  return comparison
}

const decodeBacktestInput = Schema.decodeUnknownResult(BacktestInputSchema, strictParseOptions)

const prepareReplayInput = (input: unknown, sourceReceipt: BacktestSourceReceipt, registeredProtocol?: JevProtocol) =>
  decodeBacktestInput(input).pipe(
    Result.flatMap((supplied) => prepareDecodedReplayInput(supplied, sourceReceipt, registeredProtocol)),
  )

const prepareDecodedReplayInput = (
  supplied: typeof BacktestInputSchema.Type,
  sourceReceipt: BacktestSourceReceipt,
  registeredProtocol?: JevProtocol,
) =>
  Result.gen(function* () {
    const strategyBinding =
      supplied.schemaVersion !== 'bayn.backtest.v11'
        ? yield* validateResearchStrategyBinding(supplied.strategyBinding)
        : null
    const baselineProtocol = yield* Result.gen(function* () {
      if (registeredProtocol !== undefined) return registeredProtocol
      if (strategyBinding !== null) {
        if (strategyBinding.engine === ResearchStrategyEngine.Jev) {
          const installed = resolveInstalledJevProtocolByHash(strategyBinding.protocolHash)
          if (installed !== undefined) return installed
          const expected = sourceJevProtocolDocument(strategyBinding.parameters)
          if ((yield* canonicalHashV1Result(strategyBinding.parameters)) !== (yield* canonicalHashV1Result(expected)))
            return yield* Result.fail(
              new ReplayBrokerFailure({ message: 'Replay must use the unchanged source-controlled strategy' }),
            )
          return strategyBinding.parameters
        }
        return yield* loadSharedJevProtocol()
      }
      const activeProtocol = yield* loadActiveStrategyProtocol()
      const activeParameterHash = yield* canonicalHashV1Result(activeProtocol)
      if (
        (supplied.policy === JevResearchPolicy.Candidate || supplied.policy === JevResearchPolicy.Incumbent) &&
        supplied.build.strategyBehaviorHash === activeStrategyBehaviorHash &&
        supplied.build.strategyParameterHash === activeParameterHash
      ) {
        return activeProtocol
      }
      return yield* loadSharedJevProtocol()
    })
    if (supplied.inference.models.jev !== baselineProtocol.model)
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Replay inference model differs from its protocol' }),
      )
    const policyIdentity =
      strategyBinding === null
        ? yield* nativeReplayPolicyIdentity(supplied.policy, baselineProtocol)
        : yield* nativeReplayStrategyIdentity(supplied.policy, strategyBinding, baselineProtocol)
    const alphaBaselineSources =
      supplied.schemaVersion === 'bayn.backtest.v12'
        ? yield* prepareReplayAlphaBaselineSources(supplied.strategyBinding, supplied.alphaBaselineSources)
        : []
    const alphaBaselinePreparations =
      supplied.schemaVersion === 'bayn.backtest.v13'
        ? yield* prepareReplayAlphaBaselinePreparations(supplied.strategyBinding, supplied.alphaBaselinePreparations)
        : []
    const requiresInference =
      strategyBinding === null
        ? supplied.policy !== JevResearchPolicy.Momentum
        : researchStrategyInferenceModels(strategyBinding).length !== 0
    const costs = yield* strategyBinding === null
      ? registeredReplayInferenceTariff(supplied.inference.costs, supplied.interval, supplied.policy, baselineProtocol)
      : registeredStrategyReplayInferenceTariff(supplied.inference.costs, supplied.interval, strategyBinding)
    const decoded = {
      ...supplied,
      inference: {
        ...supplied.inference,
        costs,
      },
      assets: [...supplied.assets].sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0)),
      calendar: [...supplied.calendar].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
    }
    const latencyStress =
      decoded.latencyStress === null ? null : yield* prepareSystemLatencyReplay(decoded.latencyStress)
    const registeredWindows =
      latencyStress === null
        ? null
        : yield* bindLatencyReplayInput(decoded, latencyStress.registration, latencyStress.brokerIdentity)
    yield* validateBacktestSourceManifest(decoded.source)
    yield* validateBacktestSourceCuts(decoded.source, sourceReceipt)
    if (decoded.inference.mode === 'retained-responses') {
      const recording = yield* validateReplayInferenceRecording(
        decoded.inference.recording,
        decoded.inference.recordingHash,
      )
      if (
        recording.sourceManifestHash !== (yield* canonicalHashV1Result(decoded.source)) ||
        recording.sourceRevision !== decoded.build.sourceRevision ||
        recording.strategyBehaviorHash !== decoded.build.strategyBehaviorHash ||
        recording.strategyParameterHash !== decoded.build.strategyParameterHash ||
        recording.jevInstructionsHash !== decoded.jevInstructionsHash ||
        (decoded.policy === JevResearchPolicy.Ablation && recording.calls.some((call) => call.stage === 'JEV')) ||
        (!requiresInference && recording.calls.length !== 0) ||
        recording.calls.some(
          (call) =>
            call.simulatedStartedAt < decoded.interval.startAt || call.simulatedStartedAt > decoded.interval.endAt,
        )
      )
        return yield* Result.fail(
          new ReplayBrokerFailure({ message: 'Retained inference differs from the replay source, policy or interval' }),
        )
    }
    if (
      decoded.jevInstructionsHash !==
      (yield* canonicalHashV1Result(
        hasCompositeEntryProtocol(baselineProtocol) ? jevInstructions : retainedBoxEntryInstructions,
      ))
    )
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Replay instructions differ from its compiled executable' }),
      )
    if (
      decoded.build.strategyBehaviorHash !== policyIdentity.strategy.behaviorHash ||
      decoded.build.strategyParameterHash !== policyIdentity.strategy.parameterHash
    )
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Replay must use the unchanged source-controlled strategy' }),
      )
    const protocol = baselineProtocol
    const parameterHash = policyIdentity.strategy.parameterHash
    for (const source of decoded.source.marketSources) {
      const profile = protocol.marketProfiles.find((profile) => profile.universeId === source.universeId)
      if (profile === undefined)
        return yield* Result.fail(new ReplayBrokerFailure({ message: 'Replay source market is outside the strategy' }))
      const universe = {
        universeId: profile.universeId,
        universeSymbolHash: profile.universeSymbolHash,
        symbols: profile.universe,
        topics: {
          ...profile.sourceTopics,
          features: profile.streamingInput.featureTopic,
          ...(source.topics.technicalFeatures === undefined
            ? {}
            : { technicalFeatures: source.topics.technicalFeatures }),
          ...(source.topics.webullBars === undefined ? {} : { webullBars: source.topics.webullBars }),
          ...(source.topics.taSignals === undefined || profile.universeId !== equityMarketProfile.universeId
            ? {}
            : { taSignals: source.topics.taSignals }),
        },
      }
      if ((yield* canonicalHashV1Result(universe)) !== (yield* canonicalHashV1Result(source)))
        return yield* Result.fail(
          new ReplayBrokerFailure({ message: 'Replay source universe differs from the strategy universe' }),
        )
    }
    const calendarDays = yield* Result.all(
      decoded.calendar.map((session) =>
        normalizeMarketCalendarResult([session], { start: session.date, end: session.date }),
      ),
    )
    const calendar = { sessions: calendarDays.flatMap((day) => day.sessions) }
    if (new Set(calendar.sessions.map((session) => session.date)).size !== calendar.sessions.length)
      return yield* Result.fail(new ReplayBrokerFailure({ message: 'Backtest calendar contains duplicate sessions' }))
    const openMs = Date.parse(decoded.interval.startAt)
    const closeMs = Date.parse(decoded.interval.endAt)
    const equityTape = decoded.equityExecutionTape
    const acquiredSymbols =
      sourceReceipt.value.schemaVersion === alpacaRestReplayReceiptVersion
        ? new Set(sourceReceipt.value.acquiredSymbols)
        : null
    const equityExecutionTapeScope = {
      universeId: equityMarketProfile.universeId,
      universeSymbolHash: equityMarketProfile.universeSymbolHash,
      symbols: equityMarketProfile.universe
        .filter((symbol) => acquiredSymbols === null || acquiredSymbols.has(symbol))
        .sort(),
    }
    if (
      equityTape !== undefined &&
      (decoded.latencyStress !== null ||
        !decoded.source.marketSources.some((source) => source.universeId === equityMarketProfile.universeId) ||
        equityExecutionTapeScope.symbols.length === 0 ||
        Date.parse(equityTape.startAt) > openMs ||
        Date.parse(equityTape.endAt) < closeMs)
    )
      return yield* Result.fail(
        new ReplayBrokerFailure({
          message:
            'A historical equity execution tape requires an unregistered equity replay and complete interval coverage',
        }),
      )
    if (openMs >= closeMs)
      return yield* Result.fail(new ReplayBrokerFailure({ message: 'Backtest interval must have a positive duration' }))
    if (!calendar.sessions.some((session) => Date.parse(session.openAt) > closeMs))
      return yield* Result.fail(
        new ReplayBrokerFailure({
          message: 'Backtest calendar must include the next broker session after the replay interval',
        }),
      )
    const sessions: { readonly date: typeof IsoDateSchema.Type; readonly openAt: string; readonly closeAt: string }[] =
      []
    for (let start = openMs; start < closeMs; ) {
      const date = yield* Schema.decodeUnknownResult(IsoDateSchema)(new Date(start).toISOString().slice(0, 10))
      const end = Math.min(Date.parse(date + 'T00:00:00.000Z') + 86_400_000, closeMs)
      sessions.push({ date, openAt: new Date(start).toISOString(), closeAt: new Date(end).toISOString() })
      start = end
    }
    if (decoded.assetObservationPolicy === 'retained-as-of-session' && Date.parse(decoded.assetObservationAt) > openMs)
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Retained asset observation was not available at market open' }),
      )
    if (
      decoded.equityShortAccount?.policy === 'retained-as-of-session' &&
      Date.parse(decoded.equityShortAccount.observedAt) > openMs
    )
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Retained short account observation was not available at market open' }),
      )
    if (decoded.source.coverageStartMs > openMs || decoded.source.coverageEndMs < closeMs)
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Frozen source receipt does not cover market open through close' }),
      )
    const assetSymbols = decoded.assets.map((asset) => asset.symbol)
    if (
      new Set(assetSymbols).size !== assetSymbols.length ||
      assetSymbols.length !== decoded.source.marketSources.flatMap((source) => source.symbols).length ||
      decoded.source.marketSources.flatMap((source) => source.symbols).some((symbol) => !assetSymbols.includes(symbol))
    )
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Replay asset metadata is duplicated or misses source symbols' }),
      )
    const assets = yield* Result.all(
      decoded.assets.map((asset) => normalizeRetainedAssetResult(asset, decoded.assetObservationAt)),
    )
    for (const asset of assets) {
      const instrument = decoded.assumptions.instruments[asset.symbol]
      if (
        instrument === undefined ||
        instrument.minimumQuantityAtoms !== asset.minimumQuantityAtoms ||
        instrument.quantityIncrementAtoms !== asset.quantityIncrementAtoms ||
        instrument.priceIncrementAtoms !== asset.priceIncrementAtoms
      )
        return yield* Result.fail(
          new ReplayBrokerFailure({ message: 'Frozen instrument terms differ from retained broker assets' }),
        )
    }
    const brokerSessions = calendarDays
      .flatMap((day) => day.providerSessions)
      .map((session) => ({ date: session.date, openAt: session.regularOpenAt, closeAt: session.regularCloseAt }))
      .filter((session) => Date.parse(session.openAt) >= openMs && Date.parse(session.closeAt) <= closeMs)
    const regularSessionReporting =
      decoded.schemaVersion === 'bayn.backtest.v13' && decoded.regularSessionReporting === true
    if (
      regularSessionReporting &&
      (latencyStress !== null ||
        brokerSessions[0]?.openAt !== decoded.interval.startAt ||
        brokerSessions.at(-1)?.closeAt !== decoded.interval.endAt)
    )
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Regular-session reporting requires the complete native equity window' }),
      )
    const entrySizingControl = decoded.entrySizingControl
    const freshAnchorControl = decoded.freshAnchorControl
    if (entrySizingControl !== undefined && freshAnchorControl !== undefined)
      return yield* Result.fail(
        new ReplayBrokerFailure({
          message: 'Replay cannot combine entrySizingControl and freshAnchorControl',
        }),
      )
    if (entrySizingControl !== undefined) {
      const replaySessionDates = new Set(brokerSessions.map((session) => session.date))
      if (
        decoded.latencyStress !== null ||
        decoded.schemaVersion === 'bayn.backtest.v14' ||
        (decoded.policy !== JevResearchPolicy.Candidate && decoded.policy !== JevResearchPolicy.Incumbent) ||
        (strategyBinding !== null && strategyBinding.engine !== ResearchStrategyEngine.Jev) ||
        entrySizingControl.sessions.some((rule) => !replaySessionDates.has(rule.sessionDate))
      )
        return yield* Result.fail(
          new ReplayBrokerFailure({
            message:
              'Replay entry sizing control requires an unregistered Jev replay and session rules inside its broker sessions',
          }),
        )
    }
    if (freshAnchorControl !== undefined) {
      const replaySessionDates = new Set(brokerSessions.map((session) => session.date))
      if (
        decoded.latencyStress !== null ||
        decoded.schemaVersion === 'bayn.backtest.v14' ||
        decoded.policy !== JevResearchPolicy.Candidate ||
        (strategyBinding !== null && strategyBinding.engine !== ResearchStrategyEngine.Jev) ||
        freshAnchorControl.sessions.some((sessionDate) => !replaySessionDates.has(sessionDate))
      )
        return yield* Result.fail(
          new ReplayBrokerFailure({
            message:
              'Replay fresh-anchor control requires an unregistered Candidate Jev replay and sessions inside its broker sessions',
          }),
        )
    }
    const modeledAlpha =
      supplied.schemaVersion === 'bayn.backtest.v14'
        ? yield* prepareModeledReplayAlphaBaselines(supplied.strategyBinding, sourceReceipt, brokerSessions)
        : null
    if (modeledAlpha === null && 'modeledAlphaWarmup' in sourceReceipt.value)
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Modeled history must use the offline development replay contract' }),
      )
    const runId = yield* canonicalHashV1Result({ ...decoded, assets, sourceReceiptHash: sourceReceipt.contentHash })
    const identity = yield* makeBrokerIdentity({
      schemaVersion: 'bayn.broker-identity.v2',
      provider: BrokerProvider.Alpaca,
      environment: BrokerEnvironment.Sandbox,
      accountId: `replay-${runId}`,
    })
    const retained = decoded.retainedOpeningRisk
    if (
      retained !== undefined &&
      (decoded.source.transport !== 'original-capture' ||
        latencyStress !== null ||
        brokerSessions[0] === undefined ||
        Date.parse(brokerSessions[0].openAt) !== openMs ||
        Date.parse(retained.observedAt) > openMs ||
        (retained.postedCashFeesMicros !== undefined &&
          accountTradingDate(retained.observedAt) !== brokerSessions[0].date) ||
        BigInt(retained.dayStartEquityMicros) !==
          BigInt(decoded.openingCashMicros) + BigInt(retained.postedCashFeesMicros ?? '0') ||
        BigInt(retained.peakEquityMicros) < BigInt(retained.dayStartEquityMicros))
    )
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Retained opening risk does not match the replay opening' }),
      )
    const openingRisk =
      retained === undefined
        ? undefined
        : yield* resolveExecutionRiskPolicy(
            retained.accountId,
            protocol.universe,
            BrokerEnvironment.Sandbox,
            retained.policyHash,
            policyIdentity.strategy.parameterSchemaVersion === 'bayn.intraday-alpha-policy.v3',
            jevProtocolExecutionRiskEnvelope({ schemaVersion: policyIdentity.strategy.parameterSchemaVersion }),
          ).pipe(
            Result.flatMap((policy) => canonicalHashV1Result({ ...policy, accountId: identity.accountId })),
            Result.map((riskPolicyHash) => ({
              riskPolicyHash,
              peakEquityMicros: retained.peakEquityMicros,
              ...(retained.postedCashFeesMicros === undefined
                ? {}
                : {
                    firstSession: {
                      date: accountTradingDate(retained.observedAt),
                      dayStartEquityMicros: retained.dayStartEquityMicros,
                    },
                  }),
            })),
          )
    const provenance = yield* makeRuntimeProvenanceResult({
      sourceRevision: decoded.build.sourceRevision,
      image: { repository: decoded.build.imageRepository, digest: decoded.build.imageDigest },
      strategy: policyIdentity.strategy,
    })
    return {
      input: decoded,
      sourceReceipt,
      equityExecutionTapeScope,
      runId,
      protocol,
      policyIdentity,
      assets,
      identity,
      openingRisk,
      reportingWindows: regularSessionReporting ? brokerSessions : (registeredWindows ?? sessions),
      regularSessionReporting,
      latencyStress,
      strategyBinding,
      alphaBaselineSources,
      alphaBaselinePreparations,
      modeledAlpha,
      requiresInference,
      brokerSessions,
      openMs,
      closeMs,
      runtimeBuild: {
        ...decoded.build,
        strategyParameterHash: parameterHash,
        verification: embeddedBuildMetadata === undefined ? ('development-configured' as const) : ('embedded' as const),
      },
      provenance,
    }
  })

const finalizePreparedBacktest = (
  preparedWithProvenance: Result.Result.Success<ReturnType<typeof prepareDecodedReplayInput>>,
) =>
  Result.gen(function* () {
    const { provenance, ...prepared } = preparedWithProvenance
    const {
      protocol,
      strategyBinding,
      input: { policy, build, schemaVersion },
    } = prepared
    const executableIdentity =
      schemaVersion === 'bayn.backtest.v11'
        ? yield* nativeReplayPolicyIdentity(JevResearchPolicy.Candidate, protocol)
        : yield* nativeReplayStrategyIdentity(
            JevResearchPolicy.Candidate,
            yield* makeResearchStrategyBinding({
              engine: ResearchStrategyEngine.PureEtf,
              parameters: yield* loadPureEtfPolicy(),
            }),
            yield* loadSharedJevProtocol(),
          )
    const allowedEmbeddedBuilds = [
      yield* canonicalHashV1Result({
        sourceRevision: build.sourceRevision,
        imageRepository: build.imageRepository,
        strategyBehaviorHash: activeStrategyBehaviorHash,
        strategyParameterHash: yield* canonicalHashV1Result(yield* loadActiveStrategyProtocol()),
      }),
      yield* canonicalHashV1Result({
        sourceRevision: build.sourceRevision,
        imageRepository: build.imageRepository,
        strategyBehaviorHash: executableIdentity.strategy.behaviorHash,
        strategyParameterHash: executableIdentity.strategy.parameterHash,
      }),
    ]
    if (
      embeddedBuildMetadata !== undefined &&
      !allowedEmbeddedBuilds.includes(yield* canonicalHashV1Result(embeddedBuildMetadata))
    )
      return yield* Result.fail(
        new ReplayBrokerFailure({ message: 'Replay build differs from the executable embedded build' }),
      )
    return {
      ...prepared,
      buildEvidence: {
        sourceRevision: build.sourceRevision,
        imageRepository: build.imageRepository,
        declaredImageDigest: build.imageDigest,
        imageDigestVerification: 'unverified-input' as const,
        strategyBehaviorHash: build.strategyBehaviorHash,
        strategyParameterHash: build.strategyParameterHash,
        executableStrategy: executableIdentity.strategy,
        sourceAndStrategyVerification:
          embeddedBuildMetadata === undefined ? ('configured' as const) : ('embedded' as const),
      },
      strategy: isAlphaBinding(strategyBinding)
        ? makeIntradayAlphaRuntime(strategyBinding.parameters, provenance)
        : policy === JevResearchPolicy.Ablation
          ? makeEntryAblationRuntime(makeEntryAblationPolicy(protocol), provenance)
          : policy === JevResearchPolicy.Momentum
            ? makeRepeatedMomentumRuntime(makeRepeatedMomentumPolicy(protocol), provenance)
            : makeJevStrategyRuntime(protocol, provenance),
    }
  })

export const prepareBacktest = (input: unknown, sourceReceipt: BacktestSourceReceipt) =>
  prepareReplayInput(input, sourceReceipt).pipe(Result.flatMap(finalizePreparedBacktest))

/** Internal fast path for callers that just decoded `BacktestInputSchema` with `strictParseOptions`. */
export const prepareDecodedBacktest = (input: typeof BacktestInputSchema.Type, sourceReceipt: BacktestSourceReceipt) =>
  prepareDecodedReplayInput(input, sourceReceipt).pipe(Result.flatMap(finalizePreparedBacktest))
export type PreparedBacktest = Result.Result.Success<ReturnType<typeof prepareBacktest>>

type BacktestBrokerInput = Pick<PreparedBacktest, 'input' | 'runId' | 'protocol' | 'assets'>

/** Reconstruct the producer's state from a preregistered Jev protocol without enabling a replay runtime. */
export const reproduceRegisteredJevBacktest = (
  input: typeof BacktestInputV13Schema.Type | typeof BacktestInputV11Schema.Type,
  sourceReceipt: BacktestSourceReceipt,
  registeredProtocol: JevProtocol,
) =>
  prepareReplayInput(input, sourceReceipt, registeredProtocol).pipe(
    Result.map(
      ({
        input,
        runId,
        protocol,
        assets,
        identity,
        openingRisk,
        policyIdentity,
        equityExecutionTapeScope,
        reportingWindows,
      }) => ({
        input,
        runId,
        protocol,
        assets,
        identity,
        openingRisk,
        policyIdentity,
        equityExecutionTapeScope,
        reportingWindows,
      }),
    ),
  )

export const backtestBrokerEvidenceConfig = (prepared: BacktestBrokerInput) =>
  canonicalHashV1Result(prepared.input.source).pipe(
    Result.map(
      (sourceManifestHash): ReplayBrokerEvidenceConfig => ({
        runId: prepared.runId,
        sourceManifestHash,
        openingCashMicros: prepared.input.openingCashMicros,
        protocol: {
          feed: equityMarketProfile.feed,
          delayClass: equityMarketProfile.delayClass,
          maximumQuoteAgeMs: prepared.protocol.maximumQuoteAgeMs,
          ...(hasCompositeEntryProtocol(prepared.protocol) ? { stopReplacement: 'BE30' as const } : {}),
          executionModel: prepared.protocol.executionModel,
        },
        assumptions: prepared.input.assumptions,
        fractionalTrading: prepared.input.fractionalTrading,
        ...(prepared.input.equityShortAccount === undefined
          ? {}
          : {
              shortingEnabled:
                prepared.input.equityShortAccount.shortingEnabled && !prepared.input.equityShortAccount.noShorting,
            }),
        assets: prepared.assets,
        calendar: prepared.input.calendar,
      }),
    ),
  )
export type ReplayDatabaseConfig = Pick<RuntimeConfig, 'postgres' | 'tigerBeetle' | 'operationTimeoutMs'>

export const prepareFreshReplayDatabase = (timeoutMs = 30_000) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const schema = yield* sql<Record<string, unknown>>`SELECT
    pg_catalog.current_schemas(false) = ARRAY['public']::name[] AS valid`
    if (schema[0]?.['valid'] !== true)
      return yield* new ReplayBrokerFailure({ message: 'Fresh replay requires public as the only effective schema' })
    const existing = yield* sql<Record<string, unknown>>`SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_depend d
    WHERE d.refclassid = 'pg_catalog.pg_namespace'::regclass
      AND d.refobjid = 'public'::regnamespace
  ) AS present`
    if (existing[0]?.['present'] !== false)
      return yield* new ReplayBrokerFailure({
        message:
          'Fresh replay requires an unused database with an empty public schema; preserve existing stores for recovery',
      })
    yield* postgresMigrations
  }).pipe(
    operationTimeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.fail(new ReplayBrokerFailure({ message: `Replay database setup exceeded ${timeoutMs}ms` })),
    }),
  )

export type BacktestPass = Parameters<RecordAutonomousCyclePass>[0] & {
  readonly executionIssuedAt: string
  readonly cycleResult: CycleRunResult | null
  readonly brokerState: ReplayBrokerPassState
  readonly valuation: ReplayValuationEvidence | null
  readonly valuationFailure: Readonly<Record<string, string>> | null
}

export const qualifiesReplayValuation = (valuation: ReplayValuationEvidence) =>
  valuation.marks.every(
    (mark) => !mark.staleForExecution && (mark.coverLiquidityAvailable ?? mark.bidLiquidityAvailable),
  )

/** One engine, broker, portfolio, and durable account span every declared calendar session. */
export const runBacktest = (
  prepared: PreparedBacktest,
  arrivalsPath: string,
  databases: ReplayDatabaseConfig,
  recordPass: (pass: BacktestPass) => Effect.Effect<void, OperationalError>,
  recordInference: (call: ReplayInferenceCall) => Effect.Effect<void, ReplayBrokerFailure>,
  liveProviders: ReplayInferenceProviders | null,
  equityExecutionTape?: EquityExecutionTape,
) =>
  Effect.gen(function* () {
    const tapeScope = prepared.equityExecutionTapeScope
    if (
      prepared.input.equityExecutionTape?.sha256 !== equityExecutionTape?.hash ||
      (equityExecutionTape !== undefined &&
        (prepared.input.equityExecutionTape?.startAt !== equityExecutionTape.startAt ||
          prepared.input.equityExecutionTape.endAt !== equityExecutionTape.endAt ||
          equityExecutionTape.universeId !== tapeScope.universeId ||
          equityExecutionTape.universeSymbolHash !== tapeScope.universeSymbolHash ||
          equityExecutionTape.symbols.join(',') !== tapeScope.symbols.join(',')))
    )
      return yield* new ReplayBrokerFailure({
        message: 'Replay equity execution tape differs from its declared content',
      })
    if (
      prepared.latencyStress !== null &&
      databases.operationTimeoutMs !== prepared.latencyStress.registration.obligations.configuration.operationTimeoutMs
    )
      return yield* new ReplayBrokerFailure({
        message: 'Latency replay database timeout differs from its registration',
      })
    if (
      (prepared.input.inference.mode === 'measured-providers' && prepared.requiresInference) !==
      (liveProviders !== null)
    )
      return yield* new ReplayBrokerFailure({
        message: 'Replay provider capability differs from the frozen inference mode',
      })
    const source = yield* openBacktestSource(
      arrivalsPath,
      prepared.input.source,
      prepared.runId,
      prepared.sourceReceipt,
    )
    const sql = yield* PgClient.PgClient
    yield* prepareFreshReplayDatabase(databases.operationTimeoutMs)
    const initializationStartedAtMs = prepared.openMs - 60_000
    yield* TestClock.setTime(initializationStartedAtMs)
    const providerClock = yield* OperationDeadlineClock
    if (providerClock === undefined)
      return yield* new ReplayBrokerFailure({ message: 'Native replay requires an independent elapsed-time clock' })
    const clock = yield* makeSimulatedExecutionClock(prepared.runId, source.source.sourceManifestHash, providerClock)
    const { advanceTo, advanceDeadlineTo } = yield* makeReplayTimeline(
      {
        advanceTo: (atMs) =>
          source.advanceTo(atMs, (work) =>
            clock
              .excludeSourceTime(work)
              .pipe(
                Effect.mapError((cause) => new ReplaySourceFailure({ message: 'Replay source clock failed', cause })),
              ),
          ),
      },
      clock,
      prepared.closeMs + databases.operationTimeoutMs + 10_000,
    )
    yield* advanceTo(initializationStartedAtMs)
    const inferenceCalls: ReplayInferenceCall[] = []
    const budget = makeReplayInferenceBudget(prepared.input.inference.maximumCalls)
    const recorded =
      prepared.input.inference.mode === 'retained-responses'
        ? yield* makeRecordedInferenceProviders(
            prepared.input.inference.recording,
            yield* Clock.clockWith(Effect.succeed),
          )
        : undefined
    const providers = !prepared.requiresInference ? momentumReplayProviders : (recorded?.providers ?? liveProviders)
    if (providers === null)
      return yield* new ReplayBrokerFailure({ message: 'Replay inference capability is unavailable' })
    const timing = yield* makeReplayInferenceTiming({
      measureDatabaseTime: clock.measure,
      providers,
      budget,
      providerClock,
      advanceTo,
      advanceDeadlineTo,
      excludedSourceMillis: clock.excludedSourceMillis,
      retain: (call) =>
        recordInference(call).pipe(
          Effect.andThen(
            Effect.sync(() => {
              inferenceCalls.push(call)
            }),
          ),
        ),
    })
    const run = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
      timing.run(operation).pipe(Effect.tap(() => recorded?.assertSupported ?? Effect.void))
    const broker = yield* makeReplayBroker({
      ...(yield* Effect.fromResult(backtestBrokerEvidenceConfig(prepared))),
      ...(equityExecutionTape === undefined ? {} : { equityExecutionTape }),
      submissionTime: timing.currentUtcInstant,
      advanceToArrival: advanceTo,
      quoteAt: (symbol, atMs, quoteSource) =>
        source.cursor.pipe(Effect.map((cursor) => observedQuoteAt(cursor.projection, symbol, atMs, quoteSource))),
    })
    let equityTapeIndex = 0
    yield* source.observeBroker((atMs, quote) =>
      Effect.gen(function* () {
        // The strategy clock advances both sources, while the broker's equity fills consume only its own tape.
        let equityEventTime = equityExecutionTape?.timeAt(equityTapeIndex)
        while (equityEventTime !== undefined && equityEventTime <= atMs) {
          yield* broker.observeEquityExecution(equityTapeIndex)
          equityEventTime = equityExecutionTape?.timeAt(++equityTapeIndex)
        }
        yield* broker.observeMarket(atMs, quote)
      }).pipe(
        Effect.mapError(
          (cause) => new ReplaySourceFailure({ message: 'Replay broker rejected source advancement', cause }),
        ),
      ),
    )
    const strategyBinding = prepared.strategyBinding
    const baselineGaps = new Map<string, ReplayAlphaBaselineGap>()
    const baselineUses = new Map<string, AnyReplayAlphaBaselineUse>()
    const preparedBaseline = prepared.input.schemaVersion === 'bayn.backtest.v13'
    const modeledAlpha = prepared.modeledAlpha
    const baselineUseVersion =
      modeledAlpha !== null
        ? 'bayn.replay-alpha-baseline-use.v3'
        : preparedBaseline
          ? 'bayn.replay-alpha-baseline-use.v2'
          : 'bayn.replay-alpha-baseline-use.v1'
    const baselineAvailability =
      modeledAlpha !== null
        ? modeledAlpha.sessions.filter(({ baseline }) => baseline !== null)
        : preparedBaseline
          ? prepared.alphaBaselinePreparations.map((source) => ({
              sessionDate: source.payload.sessionDate,
              availableAt: source.availableAt,
            }))
          : prepared.alphaBaselineSources.map((source) => ({
              sessionDate: source.payload.trailingBaseline.sessionDate,
              availableAt: source.availableAt,
            }))
    const runtime = yield* makeReplayExecutionRuntime({
      decisionTrigger: prepared.input.schemaVersion === 'bayn.backtest.v11' ? 'polling' : 'streaming',
      ...(prepared.openingRisk === undefined ? {} : { openingRisk: prepared.openingRisk }),
      ...(prepared.input.entrySizingControl === undefined
        ? {}
        : { entrySizingControl: prepared.input.entrySizingControl }),
      ...(prepared.input.freshAnchorControl === undefined
        ? {}
        : { freshAnchorControl: prepared.input.freshAnchorControl }),
      ...(strategyBinding === null
        ? {}
        : {
            loadAlphaBaseline: (query, observedAt, commandIssuedAt) => {
              const baselineCut = preparedBaseline || modeledAlpha !== null ? commandIssuedAt : observedAt
              return Effect.fromResult<ResearchAlphaBaselineSource, OperationalError>(
                modeledAlpha !== null
                  ? selectModeledReplayAlphaBaseline(modeledAlpha, query.sessionDate, baselineCut)
                  : preparedBaseline
                    ? selectReplayAlphaBaselinePreparation(
                        strategyBinding,
                        prepared.alphaBaselinePreparations,
                        query,
                        baselineCut,
                      )
                    : selectReplayAlphaBaselineSource(
                        strategyBinding,
                        prepared.alphaBaselineSources,
                        query,
                        baselineCut,
                      ),
              ).pipe(
                Effect.tapError((cause) =>
                  !cause.retryable
                    ? Effect.void
                    : Effect.sync(() => {
                        baselineGaps.set(`${query.sessionDate}:${baselineCut}`, {
                          reason: 'MISSING_CAUSAL_ALPHA_BASELINE',
                          sessionDate: query.sessionDate,
                          observedAt: baselineCut,
                          firstAvailableAt:
                            baselineAvailability
                              .filter((source) => source.sessionDate === query.sessionDate)
                              .toSorted((a, b) => Date.parse(a.availableAt) - Date.parse(b.availableAt))[0]
                              ?.availableAt ?? null,
                        })
                      }),
                ),
              )
            },
            recordAlphaBaselineUse: (raw) =>
              Effect.gen(function* () {
                const use = yield* Schema.decodeUnknownEffect(AnyReplayAlphaBaselineUseSchema, strictParseOptions)(raw)
                if (use.schemaVersion !== baselineUseVersion)
                  return yield* operationalError({
                    component: 'strategy',
                    operation: 'replay-alpha-baseline',
                    message: 'Alpha baseline-use version differs from its source contract',
                  })
                const previous = baselineUses.get(use.observationHash)
                if (
                  previous !== undefined &&
                  (yield* Effect.fromResult(canonicalHashV1Result(previous))) !==
                    (yield* Effect.fromResult(canonicalHashV1Result(use)))
                )
                  return yield* operationalError({
                    component: 'strategy',
                    operation: 'replay-alpha-baseline',
                    message: 'A retained alpha observation changed its original baseline-use receipt',
                  })
                baselineUses.set(use.observationHash, use)
              }).pipe(
                Effect.mapError((cause) =>
                  operationalError({
                    component: 'strategy',
                    operation: 'replay-alpha-baseline',
                    message: 'Alpha baseline-use receipt could not be retained',
                    cause,
                  }),
                ),
              ),
          }),
      decisionLatencyStress:
        prepared.latencyStress === null
          ? null
          : {
              p95FullBatchMs: prepared.latencyStress.p95FullBatchMs,
              advanceTo,
            },
      currentUtcInstant: timing.currentUtcInstant,
      config: {
        ...databases,
        build: prepared.runtimeBuild,
        reconciliationStaleThresholdMs: prepared.input.cadence.reconciliationStaleThresholdMs,
        execution: {
          brokerIdentity: prepared.identity,
          brokerAccess: BrokerAccess.ReadOnly,
          capitalAuthority: noCapitalAuthority,
        },
      },
      strategy: prepared.strategy,
      broker,
      source: source.source,
      cursor: source.cursor,
      clock,
      recordPass: () => Effect.void,
      ...prepared.input.cadence,
    }).pipe(Effect.provideService(JevClient, timing.clients.jev), run)
    const initializationCompletedAtMs = yield* Clock.currentTimeMillis
    if (initializationCompletedAtMs > prepared.openMs)
      return yield* new ReplayBrokerFailure({ message: 'Replay initialization missed the first session open' })
    const initialization = {
      startedAt: utcInstantFromEpochMillis(initializationStartedAtMs),
      completedAt: utcInstantFromEpochMillis(initializationCompletedAtMs),
      elapsedMs: initializationCompletedAtMs - initializationStartedAtMs,
      firstSessionOpenAt: utcInstantFromEpochMillis(prepared.openMs),
    }
    let previousClosingEquity = BigInt(prepared.input.openingCashMicros)
    let peakEquity =
      prepared.openingRisk === undefined ? previousClosingEquity : BigInt(prepared.openingRisk.peakEquityMicros)
    let maximumObservedDrawdown = peakEquity - previousClosingEquity
    let accruedKnownDataCost = 0n
    const allocatedDataCost = prepared.input.allocatedDataCostPerSessionMicros
    const equityAfterKnownCosts = (equityMicros: string) =>
      BigInt(equityMicros) -
      accruedKnownDataCost -
      BigInt(calculateReplayInferenceCosts(inferenceCalls, prepared.input.inference.costs).knownCostMicros)
    const observeEquity = (equity: bigint) => {
      if (equity > peakEquity) peakEquity = equity
      const drawdown = peakEquity - equity
      if (drawdown > maximumObservedDrawdown) maximumObservedDrawdown = drawdown
    }
    let nextPollAtMs = prepared.openMs
    const driveSession =
      prepared.input.schemaVersion === 'bayn.backtest.v11'
        ? driveReplaySession
        : makeStreamingReplaySession({
            nextAvailableAtMs: source.nextAvailableAtMs,
            sourceRevision: source.sourceRevision,
            brokerStateHash: broker.passSnapshot.pipe(
              Effect.flatMap((state) => Effect.fromResult(replayBrokerNotificationHash(state))),
              Effect.mapError(
                (cause) => new ReplayBrokerFailure({ message: 'Replay broker notification identity failed', cause }),
              ),
            ),
          })
    const sessions = yield* Effect.forEach(
      prepared.reportingWindows,
      (session) =>
        Effect.gen(function* () {
          const finalWindow =
            prepared.regularSessionReporting === true ||
            prepared.latencyStress !== null ||
            session === prepared.reportingWindows.at(-1)
          let valuationFailureCount = 0
          const firstCallIndex = inferenceCalls.length
          if (allocatedDataCost !== null) accruedKnownDataCost += BigInt(allocatedDataCost)
          const schedule = yield* driveSession(
            {
              ...runtime,
              advance: Clock.currentTimeMillis.pipe(
                Effect.flatMap((issuedAtMs) =>
                  run(runtime.advance).pipe(
                    Effect.tap((pass) =>
                      Effect.gen(function* () {
                        const valued = yield* Effect.result(
                          Effect.all({ account: broker.read.account, valuation: broker.valuation }),
                        )
                        const usableValuation =
                          Result.isSuccess(valued) && qualifiesReplayValuation(valued.success.valuation)
                        if (usableValuation)
                          observeEquity(equityAfterKnownCosts(valued.success.account.value.equityMicros))
                        else valuationFailureCount++
                        yield* recordPass({
                          ...pass.observation,
                          executionIssuedAt: utcInstantFromEpochMillis(issuedAtMs),
                          cycleResult: pass.result ?? null,
                          brokerState: yield* broker.passSnapshot,
                          valuation: Result.isSuccess(valued) ? valued.success.valuation : null,
                          valuationFailure: Result.isFailure(valued)
                            ? causeSummary(valued.failure)
                            : usableValuation
                              ? null
                              : { reason: 'unexecutable-held-position-mark' },
                        })
                      }),
                    ),
                  ),
                ),
              ),
            },
            advanceTo,
            Math.max(nextPollAtMs, Date.parse(session.openAt), yield* Clock.currentTimeMillis),
            Date.parse(session.closeAt),
            finalWindow,
          )
          nextPollAtMs = schedule.nextPollAtMs
          const closingEquity = yield* broker.valuationAt(session.closeAt)
          const closingNetEquity = equityAfterKnownCosts(closingEquity.equityMicros)
          if (closingEquity.valuationQualified) observeEquity(closingNetEquity)
          else valuationFailureCount++
          const reconciliation = yield* run(runtime.reconcile)
          const state = yield* broker.passSnapshot
          const netEquityChangeMicros = (closingNetEquity - previousClosingEquity).toString()
          previousClosingEquity = closingNetEquity
          const modelCosts = calculateReplayInferenceCosts(
            inferenceCalls.slice(firstCallIndex),
            prepared.input.inference.costs,
          )
          const assessed = assessBacktestSession({
            finalWindow,
            failedPassCount: schedule.failedPassCount,
            unavailableDecisionPassCount: schedule.unavailableDecisionPassCount,
            valuationFailureCount,
            reconciliation: {
              status: reconciliation.report.reconciliation.status,
              metrics: reconciliation.report.metrics,
              unknownOrderCount: reconciliation.brokerState.unknownOrderCount,
              unknownMutationCount: reconciliation.riskContext.unknownMutationCount,
            },
            remainingPositionCount: state.ledger.positions.length,
            remainingOpenOrderCount: closingEquity.openOrderCount,
          })
          const issues = [
            ...assessed.issues,
            ...equityStopEvidenceIssues(state.orders, equityExecutionTape !== undefined, session.closeAt),
            ...(modelCosts.unresolvedCallCount === 0 ? [] : [BacktestIssue.UnresolvedModelCost]),
            ...(allocatedDataCost === null ? [BacktestIssue.UnresolvedDataCost] : []),
          ]
          return {
            completion: issues.length === 0 ? ('COMPLETE' as const) : ('INCOMPLETE' as const),
            issues,
            sessionDate: session.date,
            schedule,
            valuationFailureCount,
            closingEquity,
            closingNetEquityMicros: closingNetEquity.toString(),
            modelCosts,
            allocatedDataCostMicros: prepared.input.allocatedDataCostPerSessionMicros,
            reconciliation,
            netEquityChangeMicros: issues.length === 0 ? netEquityChangeMicros : null,
            equityChangeAfterKnownCostsMicros: netEquityChangeMicros,
            remainingPositions: state.ledger.positions,
          }
        }),
      { concurrency: 1 },
    ).pipe(Effect.withSpan('bayn.backtest.sessions'))
    const brokerState = yield* broker.passSnapshot
    const decisionLatencyEvidence = yield* runtime.decisionLatencyEvidence
    const alphaBaselineGaps = [...baselineGaps.values()].sort(
      (a, b) => compareCodePoint(a.observedAt, b.observedAt) || compareCodePoint(a.sessionDate, b.sessionDate),
    )
    const modelCosts = calculateReplayInferenceCosts(inferenceCalls, prepared.input.inference.costs)
    const dataCostMicros =
      allocatedDataCost === null ? null : (BigInt(allocatedDataCost) * BigInt(sessions.length)).toString()
    const executionPnl = brokerState.ledger.netRealizedPnlAfterCostsMicros
    const issues = [
      ...equityStopEvidenceIssues(brokerState.orders, equityExecutionTape !== undefined),
      ...(alphaBaselineGaps.length === 0 ? [] : [BacktestIssue.MissingCausalAlphaBaseline]),
      ...(modelCosts.unresolvedCallCount === 0 ? [] : [BacktestIssue.UnresolvedModelCost]),
      ...(executionPnl === null ? [BacktestIssue.UnresolvedExecutionCost] : []),
      ...(allocatedDataCost === null ? [BacktestIssue.UnresolvedDataCost] : []),
      ...(decisionLatencyEvidence.unreleasedObservationHashes.length === 0
        ? []
        : [BacktestIssue.UnreleasedLatencyObservation]),
      ...(decisionLatencyEvidence.unreleasedBatchIds.length === 0 ? [] : [BacktestIssue.UnreleasedLatencyBatch]),
    ]
    const complete = sessions.every((session) => session.completion === 'COMPLETE') && issues.length === 0
    // Consume and rehash any retained tail only after the final decision; it cannot affect execution inputs.
    yield* source.finish
    return yield* Effect.gen(function* () {
      const rows = yield* sql<Record<string, unknown>>`SELECT
    (SELECT count(*)::int FROM intents WHERE account_id = ${broker.accountId}) AS intents,
    (SELECT count(*)::int FROM fills WHERE account_id = ${broker.accountId}) AS fills,
    (SELECT count(*)::int FROM accounting_transactions WHERE account_id = ${broker.accountId}) AS txns`
      const decisionRows = yield* sql<{ document: unknown }>`
      SELECT cycle_decision_document(document) AS document FROM autonomous_cycle_shadow_decisions
      WHERE document #>> '{bindings,accountId}' = ${broker.accountId}
      ORDER BY created_at, cycle_id
    `
      const decisions = yield* Effect.forEach(decisionRows, ({ document }) =>
        Effect.fromResult(decodeExecutionDecisionDocument(document)),
      )
      const closingRows = yield* sql<{ document: unknown }>`
      SELECT document FROM (
        SELECT closure.document, closure.created_at FROM autonomous_cycle_paper_closures AS closure
        JOIN autonomous_cycles AS cycle USING (cycle_id) WHERE cycle.account_id = ${broker.accountId}
        UNION ALL
        SELECT replan.document, replan.created_at FROM autonomous_cycle_paper_close_replans AS replan
        JOIN autonomous_cycles AS cycle USING (cycle_id) WHERE cycle.account_id = ${broker.accountId}
      ) AS closes ORDER BY created_at, document->>'contentHash'
    `
      const closingDecisions = yield* Effect.forEach(closingRows, ({ document }) =>
        Effect.fromResult(decodeExecutionCycleClosureResult(document)),
      )
      const generationRows = yield* sql<Record<string, unknown>>`
        SELECT
          generation_hash, activation_schema_version, previous_generation_hash, maximum,
          authority_version::text AS authority_version,
          broker_identity_schema_version, broker_identity_hash, broker_provider, broker_environment,
          qualification_run_id,
          qualification_lock_id, qualification_result_hash, protocol_hash,
          qualification_execution_policy_hash, qualification_source_revision,
          qualification_image_repository, qualification_image_digest,
          activation_source_revision, activation_image_repository, activation_image_digest,
          strategy_name, strategy_behavior_hash, strategy_parameter_hash,
          strategy_parameter_schema_version, account_id, risk_policy_hash, proof_plan_hash,
          reconciliation_id, reconciliation_content_hash, research_plan_hash, strategy_protocol_hash, activated_at
        FROM authority_generations
        WHERE account_id = ${broker.accountId} AND maximum = 'PAPER'
        ORDER BY authority_version ASC, generation_hash ASC
      `.pipe(Effect.flatMap(decodeAuthorityGenerationRows))
      const authorityGenerations = yield* Effect.forEach(generationRows, researchCapitalGrantGenerationFromRow)
      const riskPolicy = yield* Effect.fromResult(
        strategyExecutionRiskPolicy(
          prepared.identity.accountId,
          prepared.strategy,
          prepared.identity.environment,
          prepared.openingRisk?.riskPolicyHash,
        ),
      )
      const admissionClockRows = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ asOf: UtcInstantSchema })),
      )(
        yield* sql`SELECT to_char((date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond') AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "asOf"`,
      )
      const admissionAsOf = admissionClockRows[0]?.asOf
      if (admissionAsOf === undefined)
        return yield* new ReplayBrokerFailure({ message: 'Replay database admission clock is unavailable' })
      // Preserve PostgreSQL numeric text, including 128-bit TigerBeetle IDs, without binary64 conversion.
      const accountingTransactions = yield* sql<{ json: string }>`
      SELECT row_to_json(txn)::text AS json FROM accounting_transactions AS txn
      WHERE account_id = ${broker.accountId} ORDER BY occurred_at, transaction_id
    `
      const accountingReceipts = yield* sql<{ json: string }>`
      SELECT row_to_json(receipt)::text AS json FROM accounting_receipts AS receipt
      JOIN accounting_transactions AS txn USING (broker_event_id)
      WHERE txn.account_id = ${broker.accountId} ORDER BY txn.occurred_at, receipt.receipt_id
    `
      const feeAccounting = yield* sql<{ json: string }>`
      SELECT row_to_json(fee)::text AS json FROM broker_fee_accounting AS fee
      WHERE account_id = ${broker.accountId} ORDER BY fee_date, activity_id
    `
      const comparisonInput = backtestComparisonInput(prepared.input)
      const batchRows = yield* sql<{ plan: unknown; result: unknown }>`
      SELECT plan.payload AS plan, result.payload AS result
      FROM jev_batch_plans AS plan
      JOIN autonomous_cycles AS cycle ON cycle.cycle_id = plan.cycle_id
      LEFT JOIN jev_batch_results AS result ON result.batch_id = plan.batch_id
      WHERE cycle.account_id = ${broker.accountId}
      ORDER BY plan.batch_id
    `
      const batches = yield* Effect.forEach(batchRows, ({ plan: rawPlan, result: rawResult }) =>
        Effect.gen(function* () {
          const plan = yield* Effect.fromResult(decodeJevBatchPlan(rawPlan))
          const result = rawResult === null ? null : yield* Effect.fromResult(decodeJevBatchResult(plan, rawResult))
          return { plan, result }
        }),
      )
      const observationRows = yield* sql<{ content_hash: string; payload: unknown }>`
      SELECT source.content_hash, candidate_observation_payload(source.payload) AS payload FROM intraday_candidate_observations AS source
      JOIN autonomous_cycles AS cycle ON cycle.cycle_id = source.cycle_id
      WHERE cycle.account_id = ${broker.accountId} ORDER BY source.content_hash
    `
      const momentumObservations =
        prepared.input.policy !== JevResearchPolicy.Momentum
          ? []
          : yield* Effect.forEach(observationRows, (row) =>
              Effect.gen(function* () {
                const reproduced = yield* Effect.fromResult(reproduceJevCandidateObservation(row.payload))
                if (reproduced.contentHash !== row.content_hash)
                  return yield* new ReplayBrokerFailure({
                    message: 'Persisted momentum observation hash does not reproduce',
                  })
                return { contentHash: row.content_hash, payload: row.payload }
              }),
            )
      const alphaObservations = !isAlphaBinding(prepared.strategyBinding)
        ? []
        : yield* Effect.forEach(observationRows, (row) =>
            Effect.gen(function* () {
              const payload = yield* Schema.decodeUnknownEffect(IntradayAlphaObservationSchema)(
                row.payload,
                strictParseOptions,
              )
              const reproduced = yield* Effect.fromResult(reproduceIntradayAlphaObservation(payload))
              if (reproduced.contentHash !== row.content_hash)
                return yield* new ReplayBrokerFailure({
                  message: 'Persisted alpha observation hash does not reproduce',
                })
              const baselineUse = baselineUses.get(row.content_hash)
              if (baselineUse === undefined)
                return yield* new ReplayBrokerFailure({
                  message: 'Persisted alpha observation has no original baseline-use receipt',
                })
              return { contentHash: row.content_hash, payload, baselineUse }
            }),
          )
      if (baselineUses.size !== alphaObservations.length)
        return yield* new ReplayBrokerFailure({ message: 'Alpha baseline-use receipt has no retained observation' })
      if (prepared.strategyBinding !== null) {
        const sharedEvidence = {
          binding: prepared.strategyBinding,
          baselineGaps: alphaBaselineGaps,
          decisions,
          runId: prepared.runId,
          observationReleases: decisionLatencyEvidence.observationReceipts,
        }
        if (modeledAlpha !== null)
          yield* Effect.fromResult(
            verifyModeledReplayAlphaEvidence({
              ...sharedEvidence,
              modeled: modeledAlpha,
              observations: yield* Schema.decodeUnknownEffect(
                Schema.Array(ModeledReplayAlphaObservationSchema),
                strictParseOptions,
              )(alphaObservations),
            }),
          )
        else if (preparedBaseline)
          yield* Effect.fromResult(
            verifyPreparedReplayAlphaEvidence({
              ...sharedEvidence,
              preparations: prepared.alphaBaselinePreparations,
              observations: yield* Schema.decodeUnknownEffect(
                Schema.Array(PreparedReplayAlphaObservationSchema),
                strictParseOptions,
              )(alphaObservations),
            }),
          )
        else
          yield* Effect.fromResult(
            verifyReplayAlphaEvidence({
              ...sharedEvidence,
              sources: prepared.alphaBaselineSources,
              observations: yield* Schema.decodeUnknownEffect(
                Schema.Array(ReplayAlphaObservationSchema),
                strictParseOptions,
              )(alphaObservations),
            }),
          )
      }
      const brokerEvidence =
        modeledAlpha === null
          ? yield* broker.checkpoint.pipe(
              Effect.map((brokerCheckpoint) => ({
                schemaVersion:
                  prepared.input.schemaVersion === 'bayn.backtest.v11'
                    ? ('bayn.backtest-report.v9' as const)
                    : prepared.input.schemaVersion === 'bayn.backtest.v12'
                      ? ('bayn.backtest-report.v10' as const)
                      : ('bayn.backtest-report.v11' as const),
                brokerState: brokerCheckpoint.state,
                brokerCheckpoint,
              })),
            )
          : {
              schemaVersion: 'bayn.backtest-report.v13' as const,
              brokerState: summarizeReplayBrokerState(brokerState),
            }
      const simulatedAsOf =
        brokerEvidence.schemaVersion === 'bayn.backtest-report.v13'
          ? utcInstantFromEpochMillis(yield* Clock.currentTimeMillis)
          : brokerEvidence.brokerCheckpoint.observedAt
      const protectionIntents = (yield* Effect.forEach(authorityGenerations, (generation) =>
        readSystemProtectionIntents(
          {
            accountId: broker.accountId,
            generationHash: generation.generationHash,
            firstSession: '1970-01-01',
            lastSession: '9999-12-31',
            asOf: simulatedAsOf,
          },
          riskPolicy.maxBrokerStateAgeMs,
        ),
      )).flat()
      const mutations = (yield* Effect.forEach(authorityGenerations, (generation) =>
        readSystemMutationEvidence(broker.accountId, generation.generationHash, brokerState.createdAt),
      )).flat()
      const decisionAdmissions = (yield* Effect.forEach(authorityGenerations, (generation) =>
        readSystemDecisionAdmissions({
          accountId: broker.accountId,
          generationHash: generation.generationHash,
          openAt: brokerState.createdAt,
          firstSession: '1970-01-01',
          lastSession: '9999-12-31',
          asOf: admissionAsOf,
        }),
      )).flat()
      const freshAnchorEvidence =
        prepared.input.freshAnchorControl === undefined
          ? undefined
          : yield* readReplayFreshAnchorReportEvidence(sql, broker.accountId)
      const report = {
        ...brokerEvidence,
        latencyStress:
          prepared.latencyStress === null
            ? null
            : {
                protocol: prepared.latencyStress.protocol,
                protocolHash: prepared.latencyStress.protocolHash,
                calibration: prepared.latencyStress.calibration,
                ...decisionLatencyEvidence,
              },
        comparisonInput,
        comparisonInputHash: yield* Effect.fromResult(canonicalHashV1Result(comparisonInput)),
        ...(prepared.regularSessionReporting ? { replayReplicate: prepared.input.replicate } : {}),
        jevInstructions: { document: jevInstructions, contentHash: prepared.input.jevInstructionsHash },
        evidenceMode: 'simulated-production-execution' as const,
        profitability: 'UNPROVEN' as const,
        completion: complete ? ('COMPLETE' as const) : ('INCOMPLETE' as const),
        executionEvidence: { orderCount: brokerState.orders.length, fillCount: brokerState.fills.length },
        reconciledExecutionPnlAfterCostsMicros: brokerState.ledger.netRealizedPnlAfterCostsMicros,
        reconciledNetPnlAfterCostsMicros:
          complete && executionPnl !== null && dataCostMicros !== null
            ? (BigInt(executionPnl) - BigInt(modelCosts.knownCostMicros) - BigInt(dataCostMicros)).toString()
            : null,
        inference: {
          definition: prepared.input.inference,
          costs: modelCosts,
          calls: inferenceCalls,
          providerDispatchCount: recorded === undefined ? budget.dispatchCount() : 0,
          retainedCallCount: recorded?.consumedCount() ?? 0,
        },
        dataCostMicros,
        issues,
        runId: prepared.runId,
        source: source.source,
        sessionDates: prepared.reportingWindows.map((session) => session.date),
        sourceReceiptHash: prepared.sourceReceipt.contentHash,
        build: prepared.buildEvidence,
        assumptions: prepared.input.assumptions,
        initialization,
        sessions,
        schedule: {
          passCount: sessions.reduce((total, session) => total + session.schedule.passCount, 0),
          failedPassCount: sessions.reduce((total, session) => total + session.schedule.failedPassCount, 0),
        },
        netEquityChangeMicros: complete
          ? (previousClosingEquity - BigInt(prepared.input.openingCashMicros)).toString()
          : null,
        equityChangeAfterKnownCostsMicros: (
          previousClosingEquity - BigInt(prepared.input.openingCashMicros)
        ).toString(),
        peakEquityMicros: peakEquity.toString(),
        maximumObservedDrawdownMicros: complete ? maximumObservedDrawdown.toString() : null,
        maximumObservedDrawdownAfterKnownCostsMicros: maximumObservedDrawdown.toString(),
        batches,
        momentumObservations,
        ...(prepared.input.schemaVersion !== 'bayn.backtest.v11' ? { alphaObservations, alphaBaselineGaps } : {}),
        durableCounts: rows[0],
        authorityGenerations,
        decisions,
        closingDecisions,
        protectionIntents,
        mutations,
        decisionAdmissions,
        ...(freshAnchorEvidence === undefined ? {} : { freshAnchorEvidence }),
        accountingEvidence: {
          encoding: 'postgres-json-text-preserving-numeric-precision',
          transactions: accountingTransactions.map(({ json }) => json),
          receipts: accountingReceipts.map(({ json }) => json),
          fees: feeAccounting.map(({ json }) => json),
        },
        processedRecords: (yield* source.cursor).processedRecords,
      }
      return { ...report, reportHash: yield* Effect.fromResult(canonicalHashV1Result(report)) }
    }).pipe(Effect.withSpan('bayn.backtest.report-evidence'))
  })
