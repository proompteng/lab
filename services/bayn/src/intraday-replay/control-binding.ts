import { Result, Schema } from 'effect'

import { BrokerEnvironment, BrokerIdentitySchema } from '../broker/identity'
import { AccountStatus, Authority, KillState } from '../execution/contracts'
import { resolveExecutionRiskPolicy } from '../execution/risk-policy'
import { canonicalHashV1Result, canonicalJsonEqualV1, sha256 } from '../hash'
import { AccountProtectionInputsSchema } from '../jev/account-protection'
import {
  defaultJevProtocolDocument,
  jevBehaviorHashForProtocol,
  jevDocumentsByVersion,
  candidateJevProtocolV60Document,
  retainedMorningV59Document,
  retainedRollingV59Document,
  retainedVetoV59Document,
} from '../jev/protocol'
import { jevProtocolDescriptor, jevProtocolExecutionRiskEnvelope } from '../jev/protocol-registry'
import { nativeArrivalCaptureId } from '../market-data/streaming/native-arrival'
import { PolicySchema } from '../risk'
import { Sha256Schema, PositiveMicrosSchema, UnsignedMicrosSchema, strictParseOptions } from '../schemas'
import { accountTradingDate } from '../time'
import {
  BacktestInputV11Schema as BacktestInputSchema,
  RetainedReplayOpeningRiskSchema,
  type RetainedReplayOpeningRisk,
} from './backtest'
import { ControlStudyFailure } from './control-portfolio'
import {
  ControlEntryMode,
  ControlManagementMode,
  ControlStudyInputSchema,
  mechanicalReplaySourceCheck,
  prepareControlStudy,
} from './control-study'
import { NativeArrivalExportManifestSchema } from './native-arrival-export'
import { validateBacktestSourceManifest, type BacktestSourceManifest, type BacktestSourceReceipt } from './source'

const {
  source: _source,
  openingCashMicros: _cash,
  retainedOpeningRisk: _openingRisk,
  ...backtestTemplateFields
} = BacktestInputSchema.fields
const {
  backtest: _backtest,
  openingPeakEquityMicros: _peak,
  ridge: _ridge,
  falsificationCandidate: _falsification,
  ...controlTemplateFields
} = ControlStudyInputSchema.fields

/** Freeze these bytes independently before the session; binding supplies no timestamp authentication. */
export const ControlStudyPlanSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.control-study-plan.v1'),
  candidate: Schema.Struct({
    broker: BrokerIdentitySchema,
    requestHash: Sha256Schema,
    authorityGenerationHash: Sha256Schema,
    riskPolicy: PolicySchema,
  }),
  controlTemplate: Schema.Struct({
    ...controlTemplateFields,
    entry: Schema.Literal(ControlEntryMode.Deterministic),
    management: Schema.Literal(ControlManagementMode.Mechanical),
    backtest: Schema.Struct(backtestTemplateFields).check(mechanicalReplaySourceCheck),
  }),
})

export const ControlStudyOpeningSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.control-study-opening.v1'),
  broker: BrokerIdentitySchema,
  requestHash: Sha256Schema,
  build: BacktestInputSchema.fields.build,
  inputs: AccountProtectionInputsSchema,
  dailyTradedNotionalMicros: UnsignedMicrosSchema,
  postedCashFeesMicros: Schema.optionalKey(PositiveMicrosSchema),
})

export const controlStudyBindingClaims =
  'Input identity and capital binding only; no timestamp authentication, replay coverage or economic qualification' as const

export const ControlStudyBindingSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.control-study-binding.v1'),
  planSha256: Sha256Schema,
  openingSha256: Sha256Schema,
  sourceReceiptSha256: Sha256Schema,
  inputSha256: Sha256Schema,
  claims: Schema.Literal(controlStudyBindingClaims),
})
export type ControlStudyBinding = typeof ControlStudyBindingSchema.Type

const fail = (message: string) => Result.fail(new ControlStudyFailure({ message }))

const sourceJevProtocolsByParameterHash = new Map<
  string,
  { readonly schemaVersion: string; readonly universe: readonly string[] }
>()
for (const protocol of [
  ...Object.values(jevDocumentsByVersion),
  candidateJevProtocolV60Document,
  retainedMorningV59Document,
  retainedRollingV59Document,
  retainedVetoV59Document,
]) {
  const hash = canonicalHashV1Result(protocol)
  if (Result.isSuccess(hash)) sourceJevProtocolsByParameterHash.set(hash.success, protocol)
}

export const verifyControlStudyOpening = (
  opening: typeof ControlStudyOpeningSchema.Type,
  candidate: typeof ControlStudyPlanSchema.Type.candidate,
  openAt: string,
) =>
  Result.gen(function* () {
    const { inputs } = opening
    const { brokerState } = inputs.portfolio
    const policyHash = yield* canonicalHashV1Result(candidate.riskPolicy)
    const candidateProtocol = sourceJevProtocolsByParameterHash.get(opening.build.strategyParameterHash)
    const matchedProtocol =
      candidateProtocol !== undefined &&
      opening.build.strategyBehaviorHash === jevBehaviorHashForProtocol(candidateProtocol)
        ? candidateProtocol
        : undefined
    const descriptor = matchedProtocol === undefined ? undefined : jevProtocolDescriptor(matchedProtocol)
    const envelope = jevProtocolExecutionRiskEnvelope(matchedProtocol)
    if (envelope === 'v8' && descriptor?.sandboxOnly !== true)
      return yield* fail('V8 paper execution risk policy requires a sandbox-only protocol')
    if (descriptor?.capabilities.xenon === true && candidate.broker.environment !== BrokerEnvironment.Sandbox)
      return yield* fail('Xenon protocol requires the sandbox broker environment')
    const nativePolicy = yield* resolveExecutionRiskPolicy(
      candidate.broker.accountId,
      matchedProtocol?.universe ?? defaultJevProtocolDocument.universe,
      candidate.broker.environment,
      policyHash,
      false,
      envelope,
    )
    if (
      candidate.broker.identityHash !== opening.broker.identityHash ||
      candidate.requestHash !== opening.requestHash ||
      candidate.authorityGenerationHash !== inputs.authority.generationHash ||
      inputs.policy.accountId !== candidate.broker.accountId ||
      brokerState.account.accountId !== candidate.broker.accountId ||
      policyHash !== (yield* canonicalHashV1Result(inputs.policy)) ||
      policyHash !== (yield* canonicalHashV1Result(nativePolicy))
    )
      return yield* fail('Opening account, request, authority or native risk policy differs from the frozen plan')
    if (
      !inputs.accountingExact ||
      brokerState.account.status !== AccountStatus.Active ||
      inputs.unknownMutationCount !== 0 ||
      inputs.authority.maximum !== Authority.Execution ||
      inputs.authority.effective !== Authority.Execution ||
      inputs.authority.kill !== KillState.Clear ||
      inputs.reconciliation.discrepancies.length !== 0 ||
      inputs.reconciliation.expectedHash !== inputs.reconciliation.observedHash ||
      (yield* canonicalHashV1Result(inputs.reconciliation)) !==
        (yield* canonicalHashV1Result(brokerState.reconciliation))
    )
      return yield* fail('Opening requires exact native accounting, settled state and unchanged PAPER authority')
    const openMs = Date.parse(openAt)
    const observedMs = Date.parse(inputs.observedAt)
    const observations = [
      inputs.observedAt,
      inputs.authorityObservedAt,
      brokerState.account.observedAt,
      brokerState.positionsObservedAt,
      brokerState.ordersObservedAt,
      inputs.reconciliation.reconciledAt,
    ].map(Date.parse)
    if (
      inputs.tradingDate !== accountTradingDate(openAt) ||
      observations.some((at) => at > observedMs || at > openMs || openMs - at >= inputs.policy.maxBrokerStateAgeMs) ||
      Date.parse(inputs.authority.updatedAt) > Date.parse(inputs.authorityObservedAt)
    )
      return yield* fail('Opening observations must be fresh at the first session boundary and available before open')
    if (BigInt(brokerState.account.buyingPowerMicros) < BigInt(brokerState.account.cashMicros))
      return yield* fail('Opening cash must be fully available in native buying power')
    if (
      BigInt(opening.dailyTradedNotionalMicros) !== 0n ||
      (inputs.schemaVersion === 'bayn.account-protection-inputs.v2' &&
        BigInt(inputs.dailyTradedNotionalMicros) !== BigInt(opening.dailyTradedNotionalMicros)) ||
      BigInt(inputs.dayStartEquityMicros) !==
        BigInt(brokerState.account.equityMicros) + BigInt(opening.postedCashFeesMicros ?? '0') ||
      brokerState.account.cashMicros !== brokerState.account.equityMicros
    )
      return yield* fail('Opening cannot reset used daily turnover, used daily loss or noncash equity')
    return { nativePolicy, policyHash }
  })

/** Derive native retained opening risk from an authenticated sandbox opening without resetting drawdown budgets. */
export const bindControlStudyOpeningRisk = (
  opening: typeof ControlStudyOpeningSchema.Type,
  candidate: typeof ControlStudyPlanSchema.Type.candidate,
  expectedBuild: typeof BacktestInputSchema.fields.build.Type,
  evidenceSha256: string,
  openAt: string,
) =>
  Result.gen(function* () {
    const pinnedEvidenceSha256 = yield* Schema.decodeUnknownResult(Sha256Schema)(evidenceSha256)
    const { nativePolicy, policyHash } = yield* verifyControlStudyOpening(opening, candidate, openAt)
    const { inputs } = opening
    if (
      opening.broker.environment !== BrokerEnvironment.Sandbox ||
      !canonicalJsonEqualV1(opening.build, expectedBuild) ||
      inputs.portfolio.brokerState.positions.some((position) => BigInt(position.quantityAtoms) !== 0n) ||
      BigInt(inputs.dayStartEquityMicros) <= 0n ||
      BigInt(inputs.peakEquityMicros) < BigInt(inputs.dayStartEquityMicros)
    )
      return yield* fail('Retained replay opening requires the reconciled physical sandbox opening and risk budgets')
    const retainedOpeningRisk: RetainedReplayOpeningRisk = yield* Schema.decodeUnknownResult(
      RetainedReplayOpeningRiskSchema,
      strictParseOptions,
    )({
      accountId: candidate.broker.accountId,
      policyHash,
      evidenceSha256: pinnedEvidenceSha256,
      observedAt: inputs.observedAt,
      dayStartEquityMicros: inputs.dayStartEquityMicros,
      ...(opening.postedCashFeesMicros === undefined ? {} : { postedCashFeesMicros: opening.postedCashFeesMicros }),
      peakEquityMicros: inputs.peakEquityMicros,
      dailyTradedNotionalMicros: '0',
    })
    return { nativePolicy, policyHash, retainedOpeningRisk }
  }).pipe(
    Result.mapError((cause) =>
      cause instanceof ControlStudyFailure
        ? cause
        : new ControlStudyFailure({ message: 'Cannot derive retained opening risk from native opening', cause }),
    ),
  )

/** Construct and validate a bound control study from decoded plan, physical opening, original source, and receipt. */
export const prepareBoundControlStudy = (
  plan: typeof ControlStudyPlanSchema.Type,
  opening: typeof ControlStudyOpeningSchema.Type,
  source: BacktestSourceManifest,
  receipt: BacktestSourceReceipt,
  openingSha256: string,
) =>
  Result.gen(function* () {
    const { candidate, controlTemplate } = plan
    const { inputs } = opening
    const { brokerState } = inputs.portfolio
    if (
      source.transport !== 'original-capture' ||
      source.deliveryModel.schemaVersion !== 'bayn.original-capture-arrivals.v1'
    )
      return yield* fail('Source must bind the unchanged original native export')
    const { nativePolicy, policyHash, retainedOpeningRisk } = yield* bindControlStudyOpeningRisk(
      opening,
      candidate,
      controlTemplate.backtest.build,
      openingSha256,
      controlTemplate.backtest.interval.startAt,
    )
    if (
      candidate.broker.environment !== controlTemplate.riskEnvironment ||
      (controlTemplate.riskPolicy !== undefined &&
        (yield* canonicalHashV1Result(controlTemplate.riskPolicy)) !== policyHash)
    )
      return yield* fail('Opening account, request, authority or native risk policy differs from the frozen plan')
    const input = {
      ...controlTemplate,
      riskPolicy: nativePolicy,
      openingPeakEquityMicros: inputs.peakEquityMicros,
      backtest: {
        ...controlTemplate.backtest,
        source,
        openingCashMicros: brokerState.account.cashMicros,
        retainedOpeningRisk,
      },
    }
    const study = yield* prepareControlStudy(input, receipt)
    const first = study.prepared.brokerSessions[0]
    const last = study.prepared.brokerSessions.at(-1)
    if (
      first === undefined ||
      last === undefined ||
      first.openAt !== controlTemplate.backtest.interval.startAt ||
      last.closeAt !== controlTemplate.backtest.interval.endAt
    )
      return yield* fail('Comparison interval must span exact regular-session boundaries')
    return { study, nativePolicy, policyHash, retainedOpeningRisk }
  })

/** Derive capital from retained native preflight inputs, never a researcher-supplied starting balance. */
export const bindControlStudyInput = (
  rawPlan: unknown,
  openingText: string,
  rawExport: unknown,
  rawSource: unknown,
  receipt: BacktestSourceReceipt,
) =>
  Result.gen(function* () {
    const plan = yield* Schema.decodeUnknownResult(ControlStudyPlanSchema, strictParseOptions)(rawPlan)
    const opening = yield* Schema.decodeUnknownResult(
      Schema.fromJsonString(ControlStudyOpeningSchema),
      strictParseOptions,
    )(openingText)
    const exported = yield* Schema.decodeUnknownResult(NativeArrivalExportManifestSchema, strictParseOptions)(rawExport)
    const source = yield* validateBacktestSourceManifest(rawSource)
    const build = plan.controlTemplate.backtest.build
    const { verification, ...captureBuild } = exported.epoch.build
    if (
      verification !== 'embedded' ||
      (yield* canonicalHashV1Result(captureBuild)) !== (yield* canonicalHashV1Result(build)) ||
      (yield* canonicalHashV1Result(opening.build)) !== (yield* canonicalHashV1Result(build))
    )
      return yield* fail('Candidate, opening and original capture must have the same embedded build')
    if (
      source.transport !== 'original-capture' ||
      source.deliveryModel.schemaVersion !== 'bayn.original-capture-arrivals.v1' ||
      source.dataSha256 !== exported.dataSha256 ||
      source.deliveryModel.exportManifestHash !== (yield* canonicalHashV1Result(exported)) ||
      source.deliveryModel.captureId !== exported.epoch.captureId ||
      source.deliveryModel.consumerEpoch !== exported.epoch.bootstrap.epoch ||
      (yield* nativeArrivalCaptureId(exported.epoch.build, exported.epoch.bootstrap, exported.epoch.sources)) !==
        exported.epoch.captureId
    )
      return yield* fail('Source must bind the unchanged original native export')
    const { study } = yield* prepareBoundControlStudy(plan, opening, source, receipt, sha256(openingText))
    return study.input
  }).pipe(
    Result.mapError((cause) => new ControlStudyFailure({ message: 'Cannot bind prospective control inputs', cause })),
  )
