import { Result, Schema } from 'effect'

import { MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment } from '../broker/identity'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import { InferenceRateCardSchema } from '../inference-costs'
import { BacktestInputV13Schema } from '../intraday-replay/backtest'
import { ReplayBrokerCheckpointSchema } from '../intraday-replay/broker-checkpoint'
import {
  ControlStudyOpeningSchema,
  ControlStudyPlanSchema,
  verifyControlStudyOpening,
} from '../intraday-replay/control-binding'
import { registeredStrategyReplayInferenceTariff } from '../intraday-replay/inference-costs'
import { ReplayInferenceCallSchema } from '../intraday-replay/inference-timing'
import {
  validateBacktestSourceCuts,
  validateBacktestSourceManifest,
  validateBacktestSourceReceipt,
} from '../intraday-replay/source'
import { JevResearchPolicy } from '../jev/acceptance'
import type { JevProtocol } from '../jev/protocol'
import { validateOperatingCostWindow } from '../operating-cost-window'
import { IsoDateSchema, Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'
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
})
// Check the hash of the entire native report before projecting the fields used here.
const ReportSchema = Schema.Struct({
  ...Completion.fields,
  schemaVersion: Schema.Literal('bayn.backtest-report.v11'),
  evidenceMode: Schema.Literal('simulated-production-execution'),
  comparisonInput: Schema.Unknown,
  comparisonInputHash: Sha256Schema,
  sourceReceiptHash: Sha256Schema,
  runId: Sha256Schema,
  brokerCheckpoint: Schema.Unknown,
  jevInstructions: Schema.Struct({ document: Schema.Unknown, contentHash: Sha256Schema }),
  inference: Schema.Struct({ calls: Schema.Array(ReplayInferenceCallSchema) }),
  sessions: Schema.Array(Schema.Struct({ ...Completion.fields, sessionDate: IsoDateSchema })).check(
    Schema.isMinLength(1),
  ),
})

const fail = (message: string) => Result.fail(new SystemAssessmentError({ message }))
const withoutSizing = (parameters: JevProtocol) => {
  const { maximumGrossWeight: _gross, maximumSymbolWeight: _symbol, ...rest } = parameters
  return rest
}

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
  Result.gen(function* () {
    const data = yield* Schema.decodeUnknownResult(EvidenceSchema, strictParseOptions)(input)
    const { registration } = data
    const registrationHash = yield* canonicalHashV1Result(registration)
    if (registrationHash !== expectedRegistrationHash)
      return yield* fail('Sizing research differs from its independently pinned preregistration')
    const read = (hash: string) => {
      const bytes = artifacts.get(hash)
      return bytes === undefined
        ? fail(`Missing verified sizing research artifact ${hash}`)
        : Result.succeed(new TextDecoder().decode(bytes))
    }
    const { sessions, requestedRange } = yield* qualificationCalendar(registration.calendar)
    const native = yield* qualificationCalendar(registration.calendar, 'NATIVE')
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
      return yield* fail('Sizing research requires a closed native calendar sealed before its first open')
    const interval = { startAt: first.openAt, endAt: last.closeAt }
    const incumbent = registration.policies[Incumbent].strategyBinding
    const sizing = registration.policies[SizeOnly].strategyBinding
    if (
      incumbent.engine !== ResearchStrategyEngine.Jev ||
      sizing.engine !== ResearchStrategyEngine.Jev ||
      !canonicalJsonEqualV1(withoutSizing(incumbent.parameters), withoutSizing(sizing.parameters))
    )
      return yield* fail('The size-only control must preserve the incumbent Jev engine and change only sizing weights')
    if (
      registration.opening.build.strategyBehaviorHash !== incumbent.strategy.behaviorHash ||
      registration.opening.build.strategyParameterHash !== incumbent.strategy.parameterHash
    )
      return yield* fail('Physical opening must retain the registered incumbent Jev configuration')
    const accountScopes = new Set(policies.map((policy) => registration.policies[policy].accountBindingHash))
    if (
      accountScopes.size !== policies.length ||
      new Set(policies.map((policy) => registration.policies[policy].strategyBinding.protocolHash)).size !==
        policies.length ||
      new Set(policies.map((policy) => registration.policies[policy].build.imageDigest)).size !== policies.length
    )
      return yield* fail(
        'The candidate, incumbent and size-only control require distinct policy, build and cost identities',
      )
    yield* validateCostAllocationPlans(
      registration.costAllocationPlans,
      accountScopes,
      new Set(sessions.map((s) => s.sessionDate)),
    )
    yield* validateConditionalStatisticalPlan(registration.statisticalPlan, policies)
    for (const support of registration.statisticalPlan.supports)
      if (!artifacts.has(support.sourceHash))
        return yield* fail('The registered statistical support artifact is missing')
    yield* validateOperatingCostWindow(policies.flatMap((policy) => data.evidence[policy].costs.sessions))

    const capture = yield* validateBacktestSourceReceipt(yield* read(data.sourceReceiptHash), data.sourceReceiptHash)
    const physical = yield* Schema.decodeUnknownResult(
      Schema.fromJsonString(ControlStudyOpeningSchema),
      strictParseOptions,
    )(yield* read(data.openingFileHash))
    const opening = yield* bindOpeningRisk(registration.opening, physical, data.openingFileHash, first.openAt)
    const allocationRuleHash = yield* canonicalHashV1Result(costAttributionRule)
    const verifiedSources = new Set([...artifacts.keys(), allocationRuleHash])
    const rows = []
    const runs = new Set<string>()
    let commonCutHash: string | undefined
    for (const policy of policies) {
      const arm = registration.policies[policy]
      const binding = yield* validateResearchStrategyBinding(arm.strategyBinding)
      if (
        binding.engine !== ResearchStrategyEngine.Jev ||
        arm.build.strategyBehaviorHash !== binding.strategy.behaviorHash ||
        arm.build.strategyParameterHash !== binding.strategy.parameterHash
      )
        return yield* fail(`${policy} does not bind an exact Jev configuration and build`)
      const { reportFileHash, costs } = data.evidence[policy]
      const raw = yield* Schema.decodeUnknownResult(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
      )(yield* read(reportFileHash))
      const { reportHash, ...reportBody } = raw
      if (reportHash !== (yield* canonicalHashV1Result(reportBody)))
        return yield* fail(`${policy} report hash differs from its native contents`)
      const report = yield* Schema.decodeUnknownResult(ReportSchema)(reportBody)
      const comparisonInput = yield* Schema.decodeUnknownResult(
        ComparisonInputSchema,
        strictParseOptions,
      )(report.comparisonInput)
      const { build, policy: replayRole, strategyBinding, inference, ...cut } = comparisonInput
      const cutHash = yield* canonicalHashV1Result(cut)
      const checkpoint = yield* Schema.decodeUnknownResult(
        ReplayBrokerCheckpointSchema,
        strictParseOptions,
      )(report.brokerCheckpoint)
      const { checkpointHash, ...checkpointBody } = checkpoint
      if (
        report.comparisonInputHash !== (yield* canonicalHashV1Result(comparisonInput)) ||
        report.sourceReceiptHash !== data.sourceReceiptHash ||
        checkpointHash !== (yield* canonicalHashV1Result(checkpointBody)) ||
        checkpoint.sourceManifestHash !== (yield* canonicalHashV1Result(cut.source)) ||
        checkpoint.state.runId !== report.runId ||
        checkpoint.state.accountId !== `replay-${report.runId}` ||
        runs.has(report.runId) ||
        replayRole !== (policy === Incumbent ? Incumbent : Candidate) ||
        !canonicalJsonEqualV1(strategyBinding, binding) ||
        !canonicalJsonEqualV1(build, arm.build)
      )
        return yield* fail(`${policy} evidence changed or reused a registered replay identity`)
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
        report.jevInstructions.contentHash !== (yield* canonicalHashV1Result(report.jevInstructions.document))
      )
        return yield* fail(
          'Sizing research arms must use the same registered cuts, execution settings and physical opening risk',
        )
      runs.add(report.runId)
      commonCutHash = cutHash
      yield* validateBacktestSourceCuts(yield* validateBacktestSourceManifest(cut.source), capture)
      const replayCalendar = yield* normalizeMarketCalendarResult(
        cut.calendar.filter(({ date }) => requestedRange.start <= date && date <= requestedRange.end),
        requestedRange,
      )
      if (!canonicalJsonEqualV1(replayCalendar, registration.calendar))
        return yield* fail('Sizing research cannot substitute a registered market session')
      const tariff = yield* registeredStrategyReplayInferenceTariff(arm.inferenceRateCard, interval, binding)
      if (
        costs.asOf !== data.asOf ||
        !canonicalJsonEqualV1(costs.inferenceCalls, report.inference.calls) ||
        !canonicalJsonEqualV1(inference.costs, tariff)
      )
        return yield* fail(`${policy} costs differ from the retained inference, registered tariff or evidence cut`)
      const economics = yield* reproduceScopedReplayEconomics(
        {
          sessions,
          costAllocationPlans: registration.costAllocationPlans,
          allocationMicros: opening.dayStartEquityMicros,
          accountBindingHash: arm.accountBindingHash,
          allocationRuleHash,
          tariff,
        },
        {
          openingCashMicros: cut.openingCashMicros,
          feeModel: binding.parameters.executionModel,
          feeMultiplierPpm: cut.assumptions.feeMultiplierPpm,
        },
        checkpoint,
        costs,
        verifiedSources,
      )
      const reportedDates = new Set(report.sessions.map((session) => session.sessionDate))
      const complete =
        [report, ...report.sessions].every((row) => row.completion === 'COMPLETE' && row.issues.length === 0) &&
        reportedDates.size === report.sessions.length &&
        sessions.every(({ sessionDate }) => reportedDates.has(sessionDate)) &&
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
        ? yield* conditionalConfidence(registration.statisticalPlan, candidate, controls, registration.attemptIndex)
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
    Result.mapError((cause) =>
      cause instanceof SystemAssessmentError
        ? cause
        : new SystemAssessmentError({ message: 'Sizing research assessment failed', cause }),
    ),
  )
