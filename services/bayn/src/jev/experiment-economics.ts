import { JevResearchPolicy } from './acceptance'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  BacktestComparisonInputSchema,
  BacktestInputV11Schema as BacktestInputSchema,
  BacktestIssue,
  equityStopEvidenceIssues,
} from '../intraday-replay/backtest'
import { ReplayBrokerCheckpointSchema } from '../intraday-replay/broker-checkpoint'
import { calculateReplayInferenceCosts, ReplayInferenceCostSummarySchema } from '../intraday-replay/inference-costs'
import { ReplayInferenceCallSchema } from '../intraday-replay/inference-timing'
import { applyReplayFill, createReplayLedger } from '../intraday-replay/ledger'
import { SimulatedSnapshotSourceSchema } from '../market-data/streaming/evidence-schema'
import {
  GitSourceRevisionSchema,
  ImageDigestSchema,
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '../schemas'
import { JevContractError, decodeJevResponse, prepareJevRequest } from './contract'
import { decodeDecisionsResponse, prepareDecisionsRequest } from './decisions'
import { jevInstructions } from './instructions'
import { JevInstructionsSchema, type JevInstructions } from './instructions-contract'
import { compositeEvidenceVersion } from './composite-scoring'
import { JevInstructionVariantBuildSchema } from './instruction-variant'
import {
  defaultJevProtocolDocument,
  jevBehaviorHash,
  jevInstructionVariantParameterHash,
  retainedJevProtocolV46Document,
} from './protocol'
import { retainedBoxEntryInstructions } from './retained-entry-instructions'

// Decode only the consumed projection after verifying the complete original document hash.
const replayOrderFields = ReplayBrokerCheckpointSchema.fields.state.fields.orders.value.fields.order.fields
const NativeEconomicReportSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.backtest-report.v9'),
  comparisonInput: BacktestComparisonInputSchema,
  comparisonInputHash: Sha256Schema,
  jevInstructions: Schema.Struct({ contentHash: Sha256Schema, document: JevInstructionsSchema }),
  evidenceMode: Schema.Literal('simulated-production-execution'),
  runId: Sha256Schema,
  executableSha256: Sha256Schema,
  reportHash: Sha256Schema,
  inference: Schema.Struct({
    definition: BacktestInputSchema.fields.inference,
    calls: Schema.Array(ReplayInferenceCallSchema),
    providerDispatchCount: NonNegativeIntegerSchema,
    retainedCallCount: NonNegativeIntegerSchema,
    costs: ReplayInferenceCostSummarySchema,
  }),
  completion: Schema.Literals(['COMPLETE', 'INCOMPLETE']),
  issues: Schema.Array(Schema.Enum(BacktestIssue)),
  source: SimulatedSnapshotSourceSchema,
  sourceReceiptHash: Sha256Schema,
  build: Schema.Struct({
    sourceRevision: GitSourceRevisionSchema,
    imageRepository: StrictNonEmptyStringSchema,
    declaredImageDigest: ImageDigestSchema,
    imageDigestVerification: Schema.Literal('unverified-input'),
    strategyBehaviorHash: Sha256Schema,
    strategyParameterHash: Sha256Schema,
    sourceAndStrategyVerification: Schema.Literals(['configured', 'embedded']),
  }),
  assumptions: BacktestInputSchema.fields.assumptions,
  sessionDates: Schema.Array(IsoDateSchema).check(Schema.isMinLength(1), Schema.isUnique()),
  maximumObservedDrawdownMicros: Schema.NullOr(UnsignedMicrosSchema),
  reconciledExecutionPnlAfterCostsMicros: Schema.NullOr(SignedMicrosSchema),
  reconciledNetPnlAfterCostsMicros: Schema.NullOr(SignedMicrosSchema),
  dataCostMicros: Schema.NullOr(UnsignedMicrosSchema),
  brokerState: Schema.Struct({
    ledger: ReplayBrokerCheckpointSchema.fields.state.fields.ledger,
    orders: Schema.Array(
      Schema.Struct({
        order: Schema.Struct({
          assetClass: replayOrderFields.assetClass,
          orderType: replayOrderFields.orderType,
          firstArrivedAt: replayOrderFields.firstArrivedAt,
        }),
      }),
    ),
  }),
  sessions: Schema.Array(
    Schema.Struct({
      sessionDate: IsoDateSchema,
      completion: Schema.Literals(['COMPLETE', 'INCOMPLETE']),
      issues: Schema.Array(Schema.Enum(BacktestIssue)),
      closingNetEquityMicros: SignedMicrosSchema,
      modelCosts: ReplayInferenceCostSummarySchema,
      allocatedDataCostMicros: Schema.NullOr(UnsignedMicrosSchema),
      netEquityChangeMicros: Schema.NullOr(SignedMicrosSchema),
    }),
  ),
})

const CostAllocationSchema = Schema.NullOr(
  Schema.Struct({ costMicros: UnsignedMicrosSchema, evidenceHash: Sha256Schema }),
)
export const JevEconomicRegistrationSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-economic-registration.v2'),
  studyId: Sha256Schema,
  evaluatorSourceRevision: GitSourceRevisionSchema,
  compilerDependencyReceiptSha256: Sha256Schema,
  registeredAt: UtcInstantSchema,
  baseline: JevInstructionsSchema,
  candidate: JevInstructionsSchema,
  sessionDates: Schema.Array(IsoDateSchema).check(Schema.isMinLength(1), Schema.isMaxLength(366), Schema.isUnique()),
  maximumDrawdownMicros: PositiveMicrosSchema,
})
export const JevOperatingAllocationsSchema = Schema.Array(
  Schema.Struct({
    sessionDate: IsoDateSchema,
    infrastructure: CostAllocationSchema,
    research: CostAllocationSchema,
  }),
)
const NativeReportArtifactSchema = Schema.Struct({
  reportPath: StrictNonEmptyStringSchema,
  reportSha256: Sha256Schema,
  operatingAllocations: JevOperatingAllocationsSchema,
})
export const JevEconomicComparisonManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-economic-manifest.v2'),
  registration: JevEconomicRegistrationSchema,
  baseline: NativeReportArtifactSchema,
  baselineRepeat: NativeReportArtifactSchema,
  candidate: Schema.Struct({
    ...NativeReportArtifactSchema.fields,
    buildReceipt: Schema.Struct({ path: StrictNonEmptyStringSchema, sha256: Sha256Schema }),
  }),
})

const invalid = (message: string) => Result.fail(new JevContractError({ message }))
const hash = canonicalHashV1Result

/** The caller supplies the actual native replay result, including its complete paid-call and fill inventory. */
export const jevBacktestOutcome = (input: {
  readonly report: unknown
  readonly instructions: JevInstructions
  readonly operatingAllocations: unknown
  readonly variantBuild: unknown
}) =>
  Result.gen(function* () {
    const instructions = input.instructions
    const raw = yield* Schema.decodeUnknownResult(Schema.Record(Schema.String, Schema.Unknown))(input.report)
    const { reportHash, ...material } = raw
    if (reportHash !== (yield* hash(material))) return yield* invalid('Native replay report hash differs')
    const report = yield* Schema.decodeUnknownResult(NativeEconomicReportSchema)(raw)
    if (report.comparisonInput.policy !== JevResearchPolicy.Candidate)
      return yield* invalid('Instruction-variant economics require the candidate policy')
    if (report.comparisonInput.entrySizingControl !== undefined)
      return yield* invalid('Instruction-variant economics cannot bind an unregistered replay entry sizing control')
    if (report.comparisonInput.freshAnchorControl !== undefined)
      return yield* invalid('Instruction-variant economics cannot bind an unregistered replay fresh-anchor control')
    const retained = report.build.strategyParameterHash === (yield* hash(retainedJevProtocolV46Document))
    const baselineInstructions = retained ? retainedBoxEntryInstructions : jevInstructions
    const baselineParameterHash = yield* hash(retained ? retainedJevProtocolV46Document : defaultJevProtocolDocument)
    const variantBuild =
      input.variantBuild === null
        ? null
        : yield* Schema.decodeUnknownResult(JevInstructionVariantBuildSchema, strictParseOptions)(input.variantBuild)
    if (variantBuild === null && (yield* hash(instructions)) !== (yield* hash(baselineInstructions)))
      return yield* invalid('Candidate native reports require their compiler build receipt')
    if (variantBuild !== null) {
      const { receiptHash, ...material } = variantBuild
      if (
        variantBuild.spec.evaluation !== 'portfolio' ||
        receiptHash !== (yield* hash(material)) ||
        variantBuild.executableSha256 !== report.executableSha256 ||
        variantBuild.spec.sourceRevision !== report.build.sourceRevision ||
        variantBuild.spec.imageRepository !== report.build.imageRepository ||
        variantBuild.spec.baseImageDigest !== report.build.declaredImageDigest ||
        variantBuild.strategyBehaviorHash !== report.build.strategyBehaviorHash ||
        variantBuild.strategyParameterHash !== report.build.strategyParameterHash ||
        variantBuild.baselineInstructionsHash !== (yield* hash(baselineInstructions)) ||
        variantBuild.instructionsHash !== (yield* hash(instructions)) ||
        (yield* hash(variantBuild.spec.instructions)) !== variantBuild.instructionsHash
      )
        return yield* invalid(
          'Candidate compiler receipt differs from native executable, instructions or build context',
        )
    }
    if (report.comparisonInputHash !== (yield* hash(report.comparisonInput)))
      return yield* invalid('Native normalized replay inputs do not reproduce their comparison identity')
    const registeredDataCost = report.comparisonInput.allocatedDataCostPerSessionMicros
    const stopIssues = equityStopEvidenceIssues(
      report.brokerState.orders,
      report.comparisonInput.equityExecutionTape !== undefined,
    )
    if (
      report.sessions.some((session) => session.allocatedDataCostMicros !== registeredDataCost) ||
      report.dataCostMicros !==
        (registeredDataCost === null ? null : String(BigInt(registeredDataCost) * BigInt(report.sessions.length)))
    )
      return yield* invalid('Native data costs differ from the frozen allocation or its unknown coverage')
    if (
      report.jevInstructions.contentHash !== (yield* hash(instructions)) ||
      report.jevInstructions.contentHash !== (yield* hash(report.jevInstructions.document))
    )
      return yield* invalid('Native report does not bind the registered compiled Jev instructions')
    if (
      report.build.strategyBehaviorHash !== jevBehaviorHash ||
      (!retained &&
        (report.build.strategyParameterHash !== (yield* jevInstructionVariantParameterHash(instructions)) ||
          report.comparisonInput.build.strategyParameterHash !== report.build.strategyParameterHash))
    )
      return yield* invalid('Native report strategy differs from the compiled execution and cost model')
    if (report.source.runId !== report.runId) return yield* invalid('Native source belongs to another replay run')
    const costs = calculateReplayInferenceCosts(report.inference.calls, report.inference.definition.costs)
    if (report.inference.definition.mode !== 'measured-providers' || report.inference.retainedCallCount !== 0)
      return yield* invalid('Instruction-variant economics require measured provider evidence for the evaluated policy')
    if (
      report.inference.providerDispatchCount > report.inference.definition.maximumCalls ||
      report.inference.providerDispatchCount !== report.inference.calls.length
    )
      return yield* invalid('Native provider dispatch inventory differs from retained outcomes or its frozen budget')
    if ((yield* hash(costs)) !== (yield* hash(report.inference.costs)))
      return yield* invalid('Native replay inference expense does not reproduce')
    for (const call of report.inference.calls) {
      const request =
        call.schemaVersion === 'bayn.replay-inference-call.v4' || call.stage === 'JEV'
          ? yield* prepareJevRequest(call.request)
          : yield* prepareDecisionsRequest(call.request)
      if (request.requestHash !== call.requestHash || call.providerCompletedAt < call.providerStartedAt)
        return yield* invalid('Replay request differs from its measured provider call')
      if (call.stage === 'JEV' && retained) {
        for (const question of Object.values(call.request.questions)) {
          const context = Schema.decodeUnknownResult(Schema.Struct({ evidence: Schema.String }))(question.instructions)
          if (question.type !== 'noul' || Result.isFailure(context) || context.success.evidence !== instructions.entry)
            return yield* invalid('Replay used different proposal-specific Jev evidence instructions')
        }
      } else if (call.stage === 'JEV') {
        const context = Schema.decodeUnknownResult(
          Schema.Struct({
            schemaVersion: Schema.Literal(compositeEvidenceVersion),
            instructions: Schema.String,
          }),
        )(call.request.state)
        if (
          Result.isFailure(context) ||
          context.success.instructions !== instructions.entry ||
          call.request.assets === undefined ||
          call.request.questions['intraday_regime']?.type !== 'choice' ||
          !Object.values(call.request.questions).some((question) => question.type === 'score') ||
          !Object.values(call.request.questions).some((question) => question.type === 'noul')
        )
          return yield* invalid('Replay used different composite Jev evidence instructions')
      }
      if (call.outcome.status === 'RECEIVED') {
        const inference = call.outcome.inference
        if (
          call.schemaVersion !== 'bayn.replay-inference-call.v4' &&
          call.stage !== 'JEV' &&
          call.outcome.status === 'RECEIVED'
        )
          yield* decodeDecisionsResponse(call.request, call.outcome.inference.response)
        else if (
          (call.schemaVersion === 'bayn.replay-inference-call.v4' || call.stage === 'JEV') &&
          call.outcome.status === 'RECEIVED'
        )
          yield* decodeJevResponse(call.request, call.outcome.inference.response)
        if (
          inference.requestHash !== request.requestHash ||
          inference.responseHash !== (yield* hash(inference.response)) ||
          inference.startedAt < call.providerStartedAt ||
          inference.completedAt < inference.startedAt ||
          inference.completedAt > call.providerCompletedAt
        )
          return yield* invalid('Replay inference does not bind its measured provider call')
      }
    }
    let ledger = yield* createReplayLedger(report.brokerState.ledger.openingCashMicros)
    for (const fill of report.brokerState.ledger.fills)
      ledger = yield* applyReplayFill(
        ledger,
        fill,
        fill.quantityAtoms,
        defaultJevProtocolDocument.executionModel,
        report.assumptions.feeMultiplierPpm,
      )
    if (
      ledger.cashMicros !== report.brokerState.ledger.cashMicros ||
      ledger.executionFeesMicros !== report.brokerState.ledger.executionFeesMicros ||
      ledger.netRealizedPnlAfterCostsMicros !== report.brokerState.ledger.netRealizedPnlAfterCostsMicros ||
      ledger.netRealizedPnlAfterCostsMicros !== report.reconciledExecutionPnlAfterCostsMicros ||
      (yield* hash(ledger.positions)) !== (yield* hash(report.brokerState.ledger.positions))
    )
      return yield* invalid('Native replay cash, inventory or execution fees do not reproduce')
    if (
      report.completion === 'COMPLETE' &&
      (ledger.positions.length !== 0 ||
        report.reconciledNetPnlAfterCostsMicros === null ||
        report.maximumObservedDrawdownMicros === null ||
        report.dataCostMicros === null)
    )
      return yield* invalid('Complete native replay requires closed inventory, net costs and drawdown')
    const allocations = yield* Schema.decodeUnknownResult(
      JevOperatingAllocationsSchema,
      strictParseOptions,
    )(input.operatingAllocations)
    const dates = report.sessions.map((session) => session.sessionDate)
    if (
      (yield* hash(dates)) !== (yield* hash(report.sessionDates)) ||
      (yield* hash(dates)) !== (yield* hash(allocations.map((allocation) => allocation.sessionDate)))
    )
      return yield* invalid('Operating allocations must cover every native session exactly once and in order')
    const rows = []
    let operatingCost = 0n
    let operatingComplete = true
    let previous = BigInt(ledger.openingCashMicros)
    let totalNet = 0n
    let totalData = 0n
    let totalModel = 0n
    let callIndex = 0
    for (const [index, session] of report.sessions.entries()) {
      const allocation = allocations[index]
      if (allocation === undefined) return yield* invalid('Missing operating allocation')
      const sessionCalls = report.inference.calls.slice(callIndex, callIndex + session.modelCosts.callCount)
      callIndex += session.modelCosts.callCount
      if (
        (yield* hash(calculateReplayInferenceCosts(sessionCalls, report.inference.definition.costs))) !==
        (yield* hash(session.modelCosts))
      )
        return yield* invalid('Native session inference inventory or expense does not reproduce')
      if (allocation.infrastructure === null || allocation.research === null) operatingComplete = false
      if (allocation.infrastructure !== null) operatingCost += BigInt(allocation.infrastructure.costMicros)
      if (allocation.research !== null) operatingCost += BigInt(allocation.research.costMicros)
      const delta = BigInt(session.closingNetEquityMicros) - previous
      if (session.netEquityChangeMicros !== null && BigInt(session.netEquityChangeMicros) !== delta)
        return yield* invalid('Native session equity carry differs from its net outcome')
      previous = BigInt(session.closingNetEquityMicros)
      totalNet += delta
      if (session.allocatedDataCostMicros !== null) totalData += BigInt(session.allocatedDataCostMicros)
      totalModel += BigInt(session.modelCosts.knownCostMicros)
      const complete =
        report.completion === 'COMPLETE' &&
        report.issues.length === 0 &&
        stopIssues.length === 0 &&
        session.completion === 'COMPLETE' &&
        session.issues.length === 0 &&
        session.netEquityChangeMicros !== null &&
        session.allocatedDataCostMicros !== null &&
        costs.unresolvedCallCount === 0 &&
        allocation.infrastructure !== null &&
        allocation.research !== null
      rows.push({
        sessionDate: session.sessionDate,
        complete,
        netMicros: complete
          ? String(delta - BigInt(allocation.infrastructure.costMicros) - BigInt(allocation.research.costMicros))
          : null,
        knownNativeNetMicros: String(delta),
        infrastructure: allocation.infrastructure,
        research: allocation.research,
      })
    }
    if (
      callIndex !== report.inference.calls.length ||
      (report.dataCostMicros !== null && totalData !== BigInt(report.dataCostMicros)) ||
      totalModel !== BigInt(costs.knownCostMicros) ||
      (report.reconciledNetPnlAfterCostsMicros !== null &&
        (ledger.netRealizedPnlAfterCostsMicros === null ||
          BigInt(report.reconciledNetPnlAfterCostsMicros) !==
            BigInt(ledger.netRealizedPnlAfterCostsMicros) - totalData - totalModel ||
          totalNet !== BigInt(report.reconciledNetPnlAfterCostsMicros)))
    )
      return yield* invalid('Native net result differs from cash, metered inference and data costs')
    const { runId: _sourceRunId, ...sourceContext } = report.source
    return {
      reportHash: report.reportHash,
      runId: report.runId,
      executableSha256: report.executableSha256,
      variantBuildReceiptHash: variantBuild?.receiptHash ?? null,
      compilerDependencyReceiptSha256: variantBuild?.spec.dependencyReceiptSha256 ?? null,
      instructionsHash: yield* hash(instructions),
      contextHash: yield* hash({
        // Only the verified instruction-dependent parameter digest may differ between v47 arms.
        comparisonInputHash:
          !retained && variantBuild !== null
            ? yield* hash({
                ...report.comparisonInput,
                build: { ...report.comparisonInput.build, strategyParameterHash: baselineParameterHash },
              })
            : report.comparisonInputHash,
        source: sourceContext,
        sourceReceiptHash: report.sourceReceiptHash,
        assumptions: report.assumptions,
        inferenceDefinition: report.inference.definition,
        sessionDataCosts: report.sessions.map((session) => ({
          sessionDate: session.sessionDate,
          costMicros: session.allocatedDataCostMicros,
        })),
        sourceRevision: report.build.sourceRevision,
        imageDigest: report.build.declaredImageDigest,
        openingCashMicros: ledger.openingCashMicros,
        strategyBehaviorHash: report.build.strategyBehaviorHash,
        strategyParameterHash: baselineParameterHash,
        sessionDates: report.sessionDates,
      }),
      providerRequests: report.inference.providerDispatchCount,
      executionPnlMicros: ledger.netRealizedPnlAfterCostsMicros,
      knownModelCostMicros: costs.knownCostMicros,
      unresolvedModelCalls: costs.unresolvedCallCount,
      dataCostMicros: report.dataCostMicros,
      remainingPositions: ledger.positions.length,
      issues: [...new Set([...report.issues, ...stopIssues, ...report.sessions.flatMap((session) => session.issues)])],
      knownNetPnlMicros:
        ledger.netRealizedPnlAfterCostsMicros === null || ledger.positions.length !== 0
          ? null
          : String(
              BigInt(ledger.netRealizedPnlAfterCostsMicros) -
                BigInt(costs.knownCostMicros) -
                BigInt(report.dataCostMicros ?? '0') -
                operatingCost,
            ),
      costCoverage:
        operatingComplete && report.dataCostMicros !== null && costs.unresolvedCallCount === 0
          ? ('COMPLETE' as const)
          : ('KNOWN_COSTS_ONLY' as const),
      conservativeMaximumDrawdownMicros:
        report.maximumObservedDrawdownMicros === null || !operatingComplete
          ? null
          : String(BigInt(report.maximumObservedDrawdownMicros) + operatingCost),
      rows,
    }
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Jev native economic evidence failed', cause })))

export type JevBacktestOutcome = Result.Result.Success<ReturnType<typeof jevBacktestOutcome>>

export enum JevObservedNetEffect {
  Higher = 'HIGHER_NATIVE_REPLAY_NET',
  Lower = 'LOWER_NATIVE_REPLAY_NET',
  Unchanged = 'NO_MEASURED_NET_CHANGE',
  Inconclusive = 'INCONCLUSIVE',
}

export const compareJevEconomics = (
  input: unknown,
  arms: {
    readonly baseline: JevBacktestOutcome
    readonly baselineRepeat: JevBacktestOutcome
    readonly candidate: JevBacktestOutcome
  },
) =>
  Result.gen(function* () {
    const registration = yield* Schema.decodeUnknownResult(JevEconomicRegistrationSchema, strictParseOptions)(input)
    const baselineHash = yield* hash(registration.baseline)
    if (baselineHash !== (yield* hash(jevInstructions)) && baselineHash !== (yield* hash(retainedBoxEntryInstructions)))
      return yield* invalid('Economic baseline differs from the compiled Jev instructions')
    const { baseline, baselineRepeat, candidate } = arms
    if (baselineRepeat.executableSha256 !== baseline.executableSha256)
      return yield* invalid('Unchanged-prompt repeat must use the exact baseline executable')
    if (
      candidate.instructionsHash === baseline.instructionsHash ||
      candidate.executableSha256 === baseline.executableSha256 ||
      candidate.variantBuildReceiptHash === null
    )
      return yield* invalid('Candidate requires changed instructions and a distinct compiled executable')
    if (candidate.compilerDependencyReceiptSha256 !== registration.compilerDependencyReceiptSha256)
      return yield* invalid('Candidate compiler dependencies differ from the registered pinned image receipt')
    const expectedDates = registration.sessionDates
    if (expectedDates.join() !== [...expectedDates].sort().join())
      return yield* invalid('Economic sessions must be registered in chronological order')
    for (const arm of [baseline, baselineRepeat, candidate]) {
      if (
        arm.contextHash !== baseline.contextHash ||
        (yield* hash(arm.rows.map((row) => row.sessionDate))) !== (yield* hash(expectedDates))
      )
        return yield* invalid('Native arms differ in source, capital, strategy, execution assumptions or sessions')
    }
    if (
      baseline.instructionsHash !== (yield* hash(registration.baseline)) ||
      baselineRepeat.instructionsHash !== baseline.instructionsHash ||
      candidate.instructionsHash !== (yield* hash(registration.candidate)) ||
      new Set([baseline.runId, baselineRepeat.runId, candidate.runId]).size !== 3
    )
      return yield* invalid('Economic arms require distinct native runs and the registered instruction identities')
    const reasons = []
    if (Date.parse(registration.registeredAt) >= Date.parse(`${expectedDates[0]}T00:00:00.000Z`))
      reasons.push('REGISTRATION_DID_NOT_PRECEDE_TEST_SESSIONS')
    if ([baseline, baselineRepeat, candidate].some((arm) => arm.rows.some((row) => !row.complete)))
      reasons.push('INCOMPLETE_NATIVE_OUTCOMES_OR_COSTS')
    if ([baseline, baselineRepeat, candidate].some((arm) => arm.providerRequests === 0))
      reasons.push('NO_OBSERVED_JEV_REQUESTS')
    const deltas = []
    const repeats = []
    let candidateNet = 0n
    for (const [index, row] of baseline.rows.entries()) {
      const next = candidate.rows[index]
      const repeat = baselineRepeat.rows[index]
      if (
        !row.complete ||
        next?.complete !== true ||
        repeat?.complete !== true ||
        row.netMicros === null ||
        next.netMicros === null ||
        repeat.netMicros === null
      )
        continue
      deltas.push(BigInt(next.netMicros) - BigInt(row.netMicros))
      repeats.push(BigInt(repeat.netMicros) - BigInt(row.netMicros))
      candidateNet += BigInt(next.netMicros)
    }
    const complete = deltas.length === expectedDates.length
    const drawdown = candidate.conservativeMaximumDrawdownMicros
    if (drawdown === null) reasons.push('UNKNOWN_NATIVE_DRAWDOWN')
    else if (BigInt(drawdown) > BigInt(registration.maximumDrawdownMicros)) reasons.push('DRAWDOWN_LIMIT_EXCEEDED')
    const sum = (values: readonly bigint[]) => String(values.reduce((a, b) => a + b, 0n))
    const allocationHash = (arm: JevBacktestOutcome) =>
      hash(arm.rows.map(({ sessionDate, infrastructure, research }) => ({ sessionDate, infrastructure, research })))
    const delta = complete ? sum(deltas) : null
    const observedNetEffect =
      reasons.length > 0 || delta === null
        ? JevObservedNetEffect.Inconclusive
        : BigInt(delta) > 0n
          ? JevObservedNetEffect.Higher
          : BigInt(delta) < 0n
            ? JevObservedNetEffect.Lower
            : JevObservedNetEffect.Unchanged
    const material = {
      schemaVersion: 'bayn.jev-economic-comparison.v1',
      registrationHash: yield* hash(registration),
      nativeReportHashes: {
        baseline: baseline.reportHash,
        baselineRepeat: baselineRepeat.reportHash,
        candidate: candidate.reportHash,
      },
      operatingAllocationHashes: {
        baseline: yield* allocationHash(baseline),
        baselineRepeat: yield* allocationHash(baselineRepeat),
        candidate: yield* allocationHash(candidate),
      },
      candidateBuildReceiptHash: candidate.variantBuildReceiptHash,
      executableHashes: {
        baseline: baseline.executableSha256,
        baselineRepeat: baselineRepeat.executableSha256,
        candidate: candidate.executableSha256,
      },
      observedNetEffect,
      reasons,
      registrationEvidence: 'DECLARED_ONLY',
      registeredSessionCount: expectedDates.length,
      completePairedSessionCount: deltas.length,
      candidateNetMicros: complete ? String(candidateNet) : null,
      pairedNetDeltaMicros: delta,
      unchangedPromptNetDeltaMicros: complete ? sum(repeats) : null,
      pairedSessions: baseline.rows.map((row, index) => ({
        sessionDate: row.sessionDate,
        baselineNetMicros: row.netMicros,
        baselineRepeatNetMicros: baselineRepeat.rows[index]?.netMicros,
        candidateNetMicros: candidate.rows[index]?.netMicros,
      })),
      economicImprovement: 'UNPROVEN',
      qualification: 'UNQUALIFIED',
      adoption: 'NOT_AUTHORIZED',
      limitations: [
        'Native replay evidence is distinct from executable live capacity and provider billing reconciliation.',
        'Document hashes detect changed bytes; they do not authenticate the replay producer or verify the complete source and accounting graph.',
        'Observed totals are descriptive. Session count and one unchanged-prompt repeat do not establish statistical power or attribution.',
        'This document does not verify registration time, trial history, original arrival coverage, stressed execution or prospective confirmation.',
        'Use the frozen Jev acceptance protocol at its specified scope; this comparison defines no second statistical acceptance rule.',
      ],
    }
    return { ...material, comparisonHash: yield* hash(material) }
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Jev economic comparison failed', cause })))
