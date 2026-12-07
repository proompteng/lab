import { Effect, Option, Result, Schema, Stream } from 'effect'

import { MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment } from '../broker/identity'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import { InferenceRateCardSchema } from '../inference-costs'
import { instrumentMarket, MarketKind } from '../instruments'
import {
  BacktestBuildEvidenceSchema,
  BacktestInputV13Schema,
  backtestBrokerEvidenceConfig,
  backtestComparisonInput,
  equityStopEvidenceIssues,
  reproduceRegisteredJevBacktest,
} from '../intraday-replay/backtest'
import { restoreReplayBrokerCheckpoint } from '../intraday-replay/broker-checkpoint'
import { type EquityExecutionTape, readEquityExecutionTape } from '../intraday-replay/equity-execution-tape'
import {
  ControlStudyOpeningSchema,
  ControlStudyPlanSchema,
  verifyControlStudyOpening,
} from '../intraday-replay/control-binding'
import { registeredStrategyReplayInferenceTariff } from '../intraday-replay/inference-costs'
import { ReplayInferenceCallSchema } from '../intraday-replay/inference-timing'
import { validateReplayBatchInferenceCalls, validateRetainedReplayCalls } from '../intraday-replay/recorded-inference'
import { validateBacktestSourceReceipt } from '../intraday-replay/source'
import { JevResearchPolicy } from '../jev/acceptance'
import { decodeJevBatchPlan, decodeJevBatchResult, JevBatchPlanVersion } from '../jev/batch'
import { validateOperatingCostWindow } from '../operating-cost-window'
import { IsoDateSchema, NonNegativeIntegerSchema, Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { ReplayEntrySizingControlSchema, resolveSessionRuleCutoffEpochMs } from '../target-planner/entry-sizing-control'
import { qualificationCalendar } from './calendar'
import {
  ConditionalStatisticalPlanSchema,
  ConditionalStatisticalSupportSchema,
  conditionalConfidence,
  validateConditionalStatisticalPlan,
} from './conditional-confidence'
import { CostAllocationPlanSchema, validateCostAllocationPlans } from './cost-allocation'
import { costAttributionRule } from './cost-attribution'
import { SystemAssessmentError } from './economics'
import { ReplaySessionCostEvidenceSchema, reproduceScopedReplayEconomics } from './latency-economics'
import { PreparedAlphaSystemRegistrationSchema } from './policy'
import {
  ResearchStrategyBindingSchema,
  ResearchStrategyEngine,
  validateResearchStrategyBinding,
} from './strategy-binding'

const { Candidate, Incumbent } = JevResearchPolicy
const SizeOnly = 'SIZE_ONLY_JEV'
const policies = [Candidate, Incumbent, SizeOnly] as const
const { fields: replay } = BacktestInputV13Schema
const ScenarioSchema = Schema.Struct({
  marketSources: replay.source.fields.marketSources,
  usesEquityExecutionTape: Schema.Boolean,
  assumptions: replay.assumptions,
  cadence: replay.cadence,
  fractionalTrading: replay.fractionalTrading,
  inferenceMode: Schema.Literals(['measured-providers', 'retained-responses']),
  maximumCalls: replay.inference.members[0].fields.maximumCalls,
  jevInstructionsHash: Sha256Schema,
})
const ArmSchema = Schema.Struct({
  strategyBinding: ResearchStrategyBindingSchema,
  build: replay.build,
  accountBindingHash: Sha256Schema,
  inferenceRateCard: InferenceRateCardSchema,
})
const RegistrationSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-sizing-research-registration.v1'),
  registeredAt: UtcInstantSchema,
  attemptIndex: PreparedAlphaSystemRegistrationSchema.fields.attemptIndex,
  calendar: MarketCalendarObservationSchema,
  scenario: ScenarioSchema,
  sizeOnlyEntrySizingControl: ReplayEntrySizingControlSchema,
  opening: Schema.Struct({ ...ControlStudyPlanSchema.fields.candidate.fields, build: replay.build }),
  policies: Schema.Struct({ [Candidate]: ArmSchema, [Incumbent]: ArmSchema, [SizeOnly]: ArmSchema }),
  costAllocationPlans: Schema.Array(CostAllocationPlanSchema),
  statisticalPlan: Schema.Struct({
    ...ConditionalStatisticalPlanSchema.fields,
    supports: Schema.Array(
      Schema.Struct({ ...ConditionalStatisticalSupportSchema.fields, policy: Schema.Literals(policies) }),
    ),
  }),
})
const ArmEvidenceSchema = Schema.Struct({ reportFileHash: Sha256Schema, costs: ReplaySessionCostEvidenceSchema })
const EvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-sizing-research-evidence.v1'),
  registration: RegistrationSchema,
  asOf: UtcInstantSchema,
  sourceReceiptHash: Sha256Schema,
  openingFileHash: Sha256Schema,
  evidence: Schema.Struct({
    [Candidate]: ArmEvidenceSchema,
    [Incumbent]: ArmEvidenceSchema,
    [SizeOnly]: ArmEvidenceSchema,
  }),
})

const { jevInstructionsHash: _instructions, replicate: _replica, ...comparisonFields } = replay
const Completion = Schema.Struct({
  completion: Schema.Literals(['COMPLETE', 'INCOMPLETE']),
  issues: Schema.Array(Schema.String),
})
const ComparisonInputSchema = Schema.Struct({
  ...comparisonFields,
  latencyStress: Schema.Null,
  alphaBaselinePreparations: Schema.Tuple([]),
  regularSessionReporting: Schema.Literal(true),
})
// Check the hash of the entire native report before projecting the fields used here.
const ReportSchema = Schema.Struct({
  ...Completion.fields,
  schemaVersion: Schema.Literal('bayn.backtest-report.v11'),
  evidenceMode: Schema.Literal('simulated-production-execution'),
  comparisonInput: Schema.Unknown,
  comparisonInputHash: Sha256Schema,
  sourceReceiptHash: Sha256Schema,
  replayReplicate: replay.replicate,
  runId: Sha256Schema,
  build: BacktestBuildEvidenceSchema,
  brokerState: Schema.Unknown,
  brokerCheckpoint: Schema.Unknown,
  jevInstructions: Schema.Struct({ document: Schema.Unknown, contentHash: Sha256Schema }),
  batches: Schema.Array(Schema.Struct({ plan: Schema.Unknown, result: Schema.Unknown })),
  inference: Schema.Struct({
    definition: replay.inference,
    calls: Schema.Array(ReplayInferenceCallSchema),
    providerDispatchCount: NonNegativeIntegerSchema,
    retainedCallCount: NonNegativeIntegerSchema,
  }),
  sessions: Schema.Array(Schema.Struct({ ...Completion.fields, sessionDate: IsoDateSchema })).check(
    Schema.isMinLength(1),
  ),
})

const fail = (message: string) => Result.fail(new SystemAssessmentError({ message }))
const bindOpeningRisk = (
  expected: typeof RegistrationSchema.Type.opening,
  opening: typeof ControlStudyOpeningSchema.Type,
  evidenceSha256: string,
  openAt: string,
) =>
  Result.gen(function* () {
    const { inputs } = opening
    const { policyHash } = yield* verifyControlStudyOpening(opening, expected, openAt)
    if (
      opening.broker.environment !== BrokerEnvironment.Sandbox ||
      !canonicalJsonEqualV1(opening.build, expected.build) ||
      inputs.portfolio.brokerState.positions.some((position) => BigInt(position.quantityAtoms) !== 0n) ||
      BigInt(inputs.dayStartEquityMicros) <= 0n ||
      BigInt(inputs.peakEquityMicros) < BigInt(inputs.dayStartEquityMicros)
    )
      return yield* fail('Sizing research requires the preregistered, reconciled physical opening and risk budgets')
    return {
      accountId: expected.broker.accountId,
      policyHash,
      evidenceSha256,
      observedAt: inputs.observedAt,
      dayStartEquityMicros: inputs.dayStartEquityMicros,
      peakEquityMicros: inputs.peakEquityMicros,
      dailyTradedNotionalMicros: '0',
    }
  })

/** Assess independently authenticated native replay artifacts without admitting a PAPER registration. */
export const assessSizingResearch = (
  input: unknown,
  expectedRegistrationHash: string,
  artifacts: ReadonlyMap<string, Uint8Array>,
) =>
  Effect.gen(function* () {
    const data = yield* Schema.decodeUnknownEffect(EvidenceSchema, strictParseOptions)(input)
    const { registration } = data
    const registrationHash = yield* Effect.fromResult(canonicalHashV1Result(registration))
    if (registrationHash !== expectedRegistrationHash)
      return yield* new SystemAssessmentError({
        message: 'Sizing research differs from its independently pinned preregistration',
      })
    const read = (hash: string) =>
      Effect.suspend(() => {
        const bytes = artifacts.get(hash)
        return bytes === undefined
          ? Effect.fail(new SystemAssessmentError({ message: `Missing verified sizing research artifact ${hash}` }))
          : Effect.succeed(bytes)
      })
    const readText = (hash: string) => read(hash).pipe(Effect.map((bytes) => new TextDecoder().decode(bytes)))
    const { sessions, requestedRange } = yield* Effect.fromResult(qualificationCalendar(registration.calendar))
    const native = yield* Effect.fromResult(qualificationCalendar(registration.calendar, 'NATIVE'))
    const nativeOpen = native.sessions[0]?.openAt
    const first = sessions[0]
    const last = sessions.at(-1)
    const recoveryClose = registration.calendar.providerSessions.at(-1)?.sessionCloseAt
    if (
      first === undefined ||
      last === undefined ||
      nativeOpen === undefined ||
      recoveryClose === undefined ||
      first.sessionDate !== requestedRange.start ||
      last.sessionDate !== requestedRange.end ||
      registration.registeredAt >= nativeOpen ||
      data.asOf < recoveryClose
    )
      return yield* new SystemAssessmentError({
        message: 'Sizing research requires a closed native calendar sealed before its first open',
      })
    const interval = { startAt: first.openAt, endAt: last.closeAt }
    const reportingWindows = sessions.map(({ sessionDate: date, openAt, closeAt }) => ({ date, openAt, closeAt }))
    const incumbent = registration.policies[Incumbent]
    const sizing = registration.policies[SizeOnly]
    const candidateArm = registration.policies[Candidate]
    const control = registration.sizeOnlyEntrySizingControl
    if (
      incumbent.strategyBinding.engine !== ResearchStrategyEngine.Jev ||
      sizing.strategyBinding.engine !== ResearchStrategyEngine.Jev ||
      !canonicalJsonEqualV1(incumbent.strategyBinding, sizing.strategyBinding) ||
      !canonicalJsonEqualV1(incumbent.build, sizing.build) ||
      !canonicalJsonEqualV1(incumbent.inferenceRateCard, sizing.inferenceRateCard)
    )
      return yield* new SystemAssessmentError({
        message: 'The timed size-only arm must reuse the exact incumbent Jev build, protocol and tariff',
      })
    if (
      control.sessions.length !== sessions.length ||
      control.sessions.some((rule, index) => {
        const session = sessions[index]
        const cutoff = resolveSessionRuleCutoffEpochMs(rule.sessionDate, rule.effectiveFromLocalTime, control.timeZone)
        return (
          session?.sessionDate !== rule.sessionDate ||
          Option.isNone(cutoff) ||
          cutoff.value <= Date.parse(session.openAt) ||
          cutoff.value >= Date.parse(session.closeAt)
        )
      })
    )
      return yield* new SystemAssessmentError({
        message: 'The timed size-only schedule must cover every registered regular session with an interior cutoff',
      })
    if (!canonicalJsonEqualV1(registration.opening.build, incumbent.build))
      return yield* new SystemAssessmentError({
        message: 'Physical opening must retain the registered incumbent Jev build',
      })
    const accountScopes = new Set(policies.map((policy) => registration.policies[policy].accountBindingHash))
    if (
      accountScopes.size !== policies.length ||
      candidateArm.strategyBinding.protocolHash === incumbent.strategyBinding.protocolHash ||
      candidateArm.build.imageDigest === incumbent.build.imageDigest
    )
      return yield* new SystemAssessmentError({
        message: 'Sizing research requires distinct cost scopes and a distinct candidate build and protocol',
      })
    yield* Effect.fromResult(
      validateCostAllocationPlans(
        registration.costAllocationPlans,
        accountScopes,
        new Set(sessions.map((s) => s.sessionDate)),
      ),
    )
    yield* Effect.fromResult(validateConditionalStatisticalPlan(registration.statisticalPlan, policies))
    for (const support of registration.statisticalPlan.supports)
      if (!artifacts.has(support.sourceHash))
        return yield* new SystemAssessmentError({ message: 'The registered statistical support artifact is missing' })
    yield* Effect.fromResult(
      validateOperatingCostWindow(policies.flatMap((policy) => data.evidence[policy].costs.sessions)),
    )

    const capture = yield* Effect.fromResult(
      validateBacktestSourceReceipt(yield* readText(data.sourceReceiptHash), data.sourceReceiptHash),
    )
    const physical = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(ControlStudyOpeningSchema),
      strictParseOptions,
    )(yield* readText(data.openingFileHash))
    const opening = yield* Effect.fromResult(
      bindOpeningRisk(registration.opening, physical, data.openingFileHash, first.openAt),
    )
    const allocationRuleHash = yield* Effect.fromResult(canonicalHashV1Result(costAttributionRule))
    const verifiedSources = new Set([...artifacts.keys(), allocationRuleHash])
    const rows = []
    const runs = new Set<string>()
    let commonCutHash: string | undefined
    let equityExecutionTape: EquityExecutionTape | undefined
    for (const policy of policies) {
      const arm = registration.policies[policy]
      const binding = yield* Effect.fromResult(validateResearchStrategyBinding(arm.strategyBinding))
      if (
        binding.engine !== ResearchStrategyEngine.Jev ||
        arm.build.strategyBehaviorHash !== binding.strategy.behaviorHash ||
        arm.build.strategyParameterHash !== binding.strategy.parameterHash
      )
        return yield* new SystemAssessmentError({
          message: `${policy} does not bind an exact Jev configuration and build`,
        })
      const { reportFileHash, costs } = data.evidence[policy]
      const raw = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
      )(yield* readText(reportFileHash))
      const { reportHash, ...reportBody } = raw
      if (reportHash !== (yield* Effect.fromResult(canonicalHashV1Result(reportBody))))
        return yield* new SystemAssessmentError({ message: `${policy} report hash differs from its native contents` })
      const report = yield* Schema.decodeUnknownEffect(ReportSchema)(reportBody)
      const comparisonInput = yield* Schema.decodeUnknownEffect(
        ComparisonInputSchema,
        strictParseOptions,
      )(report.comparisonInput)
      const { build, policy: replayRole, strategyBinding, inference, entrySizingControl, ...cut } = comparisonInput
      const cutHash = yield* Effect.fromResult(canonicalHashV1Result(cut))
      if (
        report.comparisonInputHash !== (yield* Effect.fromResult(canonicalHashV1Result(comparisonInput))) ||
        report.sourceReceiptHash !== data.sourceReceiptHash ||
        runs.has(report.runId) ||
        replayRole !== (policy === Candidate ? Candidate : Incumbent) ||
        !canonicalJsonEqualV1(strategyBinding, binding) ||
        !canonicalJsonEqualV1(build, arm.build)
      )
        return yield* new SystemAssessmentError({
          message: `${policy} evidence changed or reused a registered replay identity`,
        })
      if (
        policy === SizeOnly
          ? entrySizingControl === undefined || !canonicalJsonEqualV1(entrySizingControl, control)
          : entrySizingControl !== undefined
      )
        return yield* new SystemAssessmentError({
          message: 'Only the size-only arm may execute the exact preregistered timed sizing schedule',
        })
      if (
        (commonCutHash !== undefined && commonCutHash !== cutHash) ||
        cut.source.transport !== 'original-capture' ||
        !canonicalJsonEqualV1(cut.source.marketSources, registration.scenario.marketSources) ||
        cut.source.coverageStartMs > Date.parse(first.openAt) ||
        cut.source.coverageEndMs < Date.parse(last.closeAt) ||
        !canonicalJsonEqualV1(cut.interval, interval) ||
        !canonicalJsonEqualV1(cut.retainedOpeningRisk, opening) ||
        cut.openingCashMicros !== opening.dayStartEquityMicros ||
        (cut.equityExecutionTape !== undefined) !== registration.scenario.usesEquityExecutionTape ||
        !canonicalJsonEqualV1(cut.assumptions, registration.scenario.assumptions) ||
        !canonicalJsonEqualV1(cut.cadence, registration.scenario.cadence) ||
        cut.fractionalTrading !== registration.scenario.fractionalTrading ||
        inference.mode !== registration.scenario.inferenceMode ||
        inference.maximumCalls !== registration.scenario.maximumCalls ||
        report.jevInstructions.contentHash !== registration.scenario.jevInstructionsHash ||
        report.jevInstructions.contentHash !==
          (yield* Effect.fromResult(canonicalHashV1Result(report.jevInstructions.document)))
      )
        return yield* new SystemAssessmentError({
          message:
            'Sizing research arms must use the same registered cuts, execution settings and physical opening risk',
        })
      runs.add(report.runId)
      commonCutHash = cutHash
      const replayCalendar = yield* Effect.fromResult(
        normalizeMarketCalendarResult(
          cut.calendar.filter(({ date }) => requestedRange.start <= date && date <= requestedRange.end),
          requestedRange,
        ),
      )
      if (!canonicalJsonEqualV1(replayCalendar, registration.calendar))
        return yield* new SystemAssessmentError({
          message: 'Sizing research cannot substitute a registered market session',
        })

      const prepared = yield* Effect.fromResult(
        reproduceRegisteredJevBacktest(
          {
            ...comparisonInput,
            replicate: report.replayReplicate,
            jevInstructionsHash: report.jevInstructions.contentHash,
          },
          capture,
          binding.parameters,
        ),
      )
      if (
        report.runId !== prepared.runId ||
        !canonicalJsonEqualV1(backtestComparisonInput(prepared.input), comparisonInput) ||
        report.build.sourceRevision !== build.sourceRevision ||
        report.build.imageRepository !== build.imageRepository ||
        report.build.declaredImageDigest !== build.imageDigest ||
        report.build.strategyBehaviorHash !== binding.strategy.behaviorHash ||
        report.build.strategyParameterHash !== binding.strategy.parameterHash ||
        !canonicalJsonEqualV1(prepared.reportingWindows, reportingWindows) ||
        !canonicalJsonEqualV1(
          report.sessions.map((session) => session.sessionDate),
          sessions.map((session) => session.sessionDate),
        )
      )
        return yield* new SystemAssessmentError({
          message: `${policy} report differs from the native run, build or session windows`,
        })

      if (cut.equityExecutionTape !== undefined && equityExecutionTape === undefined)
        equityExecutionTape = yield* readEquityExecutionTape(
          Stream.make(yield* read(cut.equityExecutionTape.sha256)),
          cut.equityExecutionTape,
          prepared.equityExecutionTapeScope,
        )
      const brokerConfig = {
        ...(yield* Effect.fromResult(backtestBrokerEvidenceConfig(prepared))),
        ...(equityExecutionTape === undefined ? {} : { equityExecutionTape }),
      }
      const checkpoint = yield* Effect.fromResult(restoreReplayBrokerCheckpoint(report.brokerCheckpoint, brokerConfig))
      if (
        checkpoint.state.ledger.fills.some(
          (fill) => equityExecutionTape === undefined || instrumentMarket(fill.symbol) !== MarketKind.Equity,
        )
      )
        return yield* new SystemAssessmentError({
          message: `${policy} replay fills require a verified equity execution tape for quote provenance`,
        })
      if (!canonicalJsonEqualV1(report.brokerState, checkpoint.state))
        return yield* new SystemAssessmentError({
          message: `${policy} report broker state differs from its validated checkpoint`,
        })
      const tariff = yield* Effect.fromResult(
        registeredStrategyReplayInferenceTariff(arm.inferenceRateCard, interval, binding),
      )
      const retainedResponses = inference.mode === 'retained-responses'
      const callCount = report.inference.calls.length
      if (
        costs.asOf !== data.asOf ||
        !canonicalJsonEqualV1(costs.inferenceCalls, report.inference.calls) ||
        !canonicalJsonEqualV1(report.inference.definition, inference) ||
        !canonicalJsonEqualV1(inference.costs, tariff) ||
        callCount > inference.maximumCalls ||
        report.inference.providerDispatchCount !== (retainedResponses ? 0 : callCount) ||
        report.inference.retainedCallCount !== (retainedResponses ? callCount : 0)
      )
        return yield* new SystemAssessmentError({
          message: `${policy} costs differ from the retained inference, registered tariff or evidence cut`,
        })
      if (retainedResponses)
        yield* Effect.fromResult(validateRetainedReplayCalls(inference.recording, report.inference.calls))
      const batchProtocolHash = yield* Effect.fromResult(canonicalHashV1Result(prepared.protocol))
      const batchResults = yield* Effect.fromResult(
        Result.all(
          report.batches.map(({ plan: rawPlan, result }) =>
            Result.gen(function* () {
              const plan = yield* decodeJevBatchPlan(rawPlan)
              if (plan.schemaVersion !== JevBatchPlanVersion.V8 || plan.protocolHash !== batchProtocolHash)
                return yield* fail(`${policy} batch differs from the registered Jev protocol`)
              return result === null ? null : yield* decodeJevBatchResult(plan, result)
            }),
          ),
        ),
      )
      yield* Effect.fromResult(validateReplayBatchInferenceCalls(batchResults, report.inference.calls))
      const economics = yield* Effect.fromResult(
        reproduceScopedReplayEconomics(
          {
            sessions,
            costAllocationPlans: registration.costAllocationPlans,
            allocationMicros: opening.dayStartEquityMicros,
            accountBindingHash: arm.accountBindingHash,
            allocationRuleHash,
            tariff,
          },
          {
            openingCashMicros: brokerConfig.openingCashMicros,
            feeModel: brokerConfig.protocol.executionModel,
            feeMultiplierPpm: brokerConfig.assumptions.feeMultiplierPpm,
          },
          checkpoint,
          costs,
          verifiedSources,
        ),
      )
      const complete =
        [report, ...report.sessions].every((row) => row.completion === 'COMPLETE' && row.issues.length === 0) &&
        equityStopEvidenceIssues(checkpoint.state.orders, equityExecutionTape !== undefined).length === 0 &&
        economics.every((session) => session.complete)
      rows.push({ policy, protocolHash: binding.protocolHash, reportFileHash, complete, sessions: economics })
    }
    const series = rows.map((row) => {
      const netProfitMicros = row.sessions.map((session) => session.netEconomicPnlMicros)
      return row.complete && netProfitMicros.every((amount) => amount !== null)
        ? { policy: row.policy, netProfitMicros }
        : null
    })
    const [candidate, ...controls] = series
    const confidence =
      candidate !== undefined && candidate !== null && controls.every((control) => control !== null)
        ? yield* Effect.fromResult(
            conditionalConfidence(registration.statisticalPlan, candidate, controls, registration.attemptIndex),
          )
        : null
    return {
      schemaVersion: 'bayn.jev-sizing-research-report.v1',
      scope: 'RESEARCH_ONLY',
      qualification: 'NOT_ASSESSED',
      registrationHash,
      commonCutHash,
      openingRiskHash: data.openingFileHash,
      asOf: data.asOf,
      policies: rows,
      confidence,
    }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof SystemAssessmentError
        ? cause
        : new SystemAssessmentError({
            message: cause instanceof Error ? cause.message : 'Sizing research assessment failed',
            cause,
          }),
    ),
  )
