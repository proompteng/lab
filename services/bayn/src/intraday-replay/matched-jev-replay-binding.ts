import { Effect, FileSystem, Option, Path, Result, Schema } from 'effect'

import { canonicalHashV1Result, canonicalJsonEqualV1, sha256 } from '../hash'
import { InferenceRateCardSchema } from '../inference-costs'
import { JevResearchPolicy } from '../jev/acceptance'
import {
  IsoDateSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '../schemas'
import {
  ResearchStrategyBindingSchema,
  ResearchStrategyEngine,
  validateResearchStrategyBinding,
} from '../system-assessment/strategy-binding'
import { ReplayEntrySizingControlSchema, resolveSessionRuleCutoffEpochMs } from '../target-planner/entry-sizing-control'
import { ReplayFreshAnchorControlSchema } from '../target-planner/fresh-anchor-control'
import {
  BacktestInputV13Schema,
  RetainedReplayOpeningRiskSchema,
  backtestComparisonInput,
  prepareBacktest,
  reproduceRegisteredJevBacktest,
} from './backtest'
import {
  ControlStudyBindingSchema,
  ControlStudyOpeningSchema,
  ControlStudyPlanSchema,
  bindControlStudyOpeningRisk,
  prepareBoundControlStudy,
} from './control-binding'
import { ControlStudyFailure } from './control-portfolio'
import { ControlStudyInputSchema } from './control-study'
import { EquityExecutionTapeReferenceSchema, type EquityExecutionTapeReference } from './equity-execution-tape'
import { registeredStrategyReplayInferenceTariff } from './inference-costs'
import { ReplayInferenceRecordingSchema, validateReplayInferenceRecording } from './recorded-inference'
import type { BacktestSourceReceipt } from './source'

export enum MatchedJevReplayArm {
  Candidate = 'JEV',
  Incumbent = 'INCUMBENT_JEV',
  SizeOnly = 'SIZE_ONLY_JEV',
}

export const matchedJevReplayArms = [
  MatchedJevReplayArm.Candidate,
  MatchedJevReplayArm.Incumbent,
  MatchedJevReplayArm.SizeOnly,
] as const

export const matchedJevReplayArmFileName = {
  [MatchedJevReplayArm.Candidate]: 'jev.json',
  [MatchedJevReplayArm.Incumbent]: 'incumbent-jev.json',
  [MatchedJevReplayArm.SizeOnly]: 'size-only-jev.json',
} as const

export type MatchedJevReplayArmFileName = (typeof matchedJevReplayArmFileName)[MatchedJevReplayArm]

const { fields: replayFields } = BacktestInputV13Schema

export const MatchedJevReplayScenarioSchema = Schema.Struct({
  marketSources: replayFields.source.fields.marketSources,
  usesEquityExecutionTape: Schema.Boolean,
  assumptions: replayFields.assumptions,
  cadence: replayFields.cadence,
  fractionalTrading: replayFields.fractionalTrading,
  inferenceMode: Schema.Literals(['measured-providers', 'retained-responses']),
  maximumCalls: replayFields.inference.members[0].fields.maximumCalls,
  jevInstructionsHash: Sha256Schema,
})

export const MatchedJevReplaySpecSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.matched-jev-replay-spec.v1'),
  strategyBinding: ResearchStrategyBindingSchema,
  build: replayFields.build,
  inferenceRateCard: InferenceRateCardSchema,
  scenario: MatchedJevReplayScenarioSchema,
  entrySizingControl: ReplayEntrySizingControlSchema,
  freshAnchorControl: ReplayFreshAnchorControlSchema,
  replicates: Schema.optionalKey(
    Schema.Struct({
      [MatchedJevReplayArm.Candidate]: replayFields.replicate,
      [MatchedJevReplayArm.Incumbent]: replayFields.replicate,
      [MatchedJevReplayArm.SizeOnly]: replayFields.replicate,
    }),
  ),
})
export type MatchedJevReplaySpec = typeof MatchedJevReplaySpecSchema.Type

export const matchedJevReplayManifestClaims =
  'Offline v13 replay input materialization only; no system-assess-sizing registration, statistical support, operating-expense receipts, replay execution, timestamp authentication, economic qualification or promotion authority' as const

export const MatchedJevReplayArmManifestSchema = Schema.Struct({
  arm: Schema.Enum(MatchedJevReplayArm),
  file: Schema.Literals(['jev.json', 'incumbent-jev.json', 'size-only-jev.json']),
  fileSha256: Sha256Schema,
  policy: Schema.Literals([JevResearchPolicy.Candidate, JevResearchPolicy.Incumbent]),
  runId: Sha256Schema,
  comparisonInputHash: Sha256Schema,
  simulatedAccountId: StrictNonEmptyStringSchema,
  openingRiskPolicyHash: Sha256Schema,
  hasEntrySizingControl: Schema.Boolean,
  hasFreshAnchorControl: Schema.Boolean,
})

export const MatchedJevReplayManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.matched-jev-replay-inputs.v1'),
  scope: Schema.Literal('OFFLINE_REPLAY_INPUT_MATERIALIZATION_ONLY'),
  qualification: Schema.Literal('NOT_ASSESSED'),
  promotionAuthority: Schema.Literal('NONE'),
  claims: Schema.Literal(matchedJevReplayManifestClaims),
  upstream: Schema.Struct({
    bindingSha256: Sha256Schema,
    boundInputSha256: Sha256Schema,
    planSha256: Sha256Schema,
    openingSha256: Sha256Schema,
    sourceReceiptSha256: Sha256Schema,
    specSha256: Sha256Schema,
    equityExecutionTape: Schema.NullOr(EquityExecutionTapeReferenceSchema),
    inferenceRecordingFileSha256: Schema.NullOr(Sha256Schema),
  }),
  strategyProtocolHash: Sha256Schema,
  commonCutHash: Sha256Schema,
  costObjective: ControlStudyInputSchema.fields.costObjective,
  allocatedDataCostPerSessionMicros: replayFields.allocatedDataCostPerSessionMicros,
  operatingExpensesStatus: Schema.Literals(['UNKNOWN', 'DECLARED_ALLOCATION_PENDING_INVOICE_VERIFICATION']),
  retainedOpeningRisk: RetainedReplayOpeningRiskSchema,
  reportingWindows: Schema.Array(
    Schema.Struct({
      date: IsoDateSchema,
      openAt: UtcInstantSchema,
      closeAt: UtcInstantSchema,
    }),
  ).check(Schema.isMinLength(1)),
  arms: Schema.Struct({
    [MatchedJevReplayArm.Candidate]: MatchedJevReplayArmManifestSchema,
    [MatchedJevReplayArm.Incumbent]: MatchedJevReplayArmManifestSchema,
    [MatchedJevReplayArm.SizeOnly]: MatchedJevReplayArmManifestSchema,
  }),
})
export type MatchedJevReplayManifest = typeof MatchedJevReplayManifestSchema.Type

export interface MatchedJevReplayUpstreamPins {
  readonly bindingSha256: string
  readonly boundInputSha256: string
  readonly planSha256: string
  readonly openingSha256: string
  readonly sourceReceiptSha256: string
  readonly specSha256: string
}

export interface BindMatchedJevReplayInputsRequest {
  readonly rawBinding: unknown
  readonly rawBoundInput: unknown
  readonly rawPlan: unknown
  readonly rawOpening: unknown
  readonly rawSpec: unknown
  readonly sourceReceipt: BacktestSourceReceipt
  readonly pins: MatchedJevReplayUpstreamPins
  readonly equityExecutionTape?: EquityExecutionTapeReference
  readonly inferenceRecording?: {
    readonly raw: unknown
    readonly fileSha256: string
  }
}

export interface BoundMatchedJevReplayArm {
  readonly arm: MatchedJevReplayArm
  readonly file: MatchedJevReplayArmFileName
  readonly policy: JevResearchPolicy.Candidate | JevResearchPolicy.Incumbent
  readonly input: typeof BacktestInputV13Schema.Type
  readonly runId: string
  readonly comparisonInputHash: string
  readonly simulatedAccountId: string
  readonly openingRiskPolicyHash: string
}

export interface BoundMatchedJevReplayInputs {
  readonly upstream: MatchedJevReplayManifest['upstream']
  readonly strategyProtocolHash: string
  readonly commonCutHash: string
  readonly costObjective: typeof ControlStudyInputSchema.Type.costObjective
  readonly allocatedDataCostPerSessionMicros: typeof BacktestInputV13Schema.Type.allocatedDataCostPerSessionMicros
  readonly retainedOpeningRisk: typeof RetainedReplayOpeningRiskSchema.Type
  readonly reportingWindows: readonly {
    readonly date: string
    readonly openAt: string
    readonly closeAt: string
  }[]
  readonly equityExecutionTapeScope: {
    readonly universeId: string
    readonly universeSymbolHash: string
    readonly symbols: readonly string[]
  }
  readonly arms: {
    readonly [MatchedJevReplayArm.Candidate]: BoundMatchedJevReplayArm
    readonly [MatchedJevReplayArm.Incumbent]: BoundMatchedJevReplayArm
    readonly [MatchedJevReplayArm.SizeOnly]: BoundMatchedJevReplayArm
  }
}

const UpstreamPinsSchema = Schema.Struct({
  bindingSha256: Sha256Schema,
  boundInputSha256: Sha256Schema,
  planSha256: Sha256Schema,
  openingSha256: Sha256Schema,
  sourceReceiptSha256: Sha256Schema,
  specSha256: Sha256Schema,
})

const fail = (message: string) => Result.fail(new ControlStudyFailure({ message }))

const coversSessionsWithInteriorCutoff = (
  sessions: readonly { readonly date: string; readonly openAt: string; readonly closeAt: string }[],
  rules: readonly { readonly sessionDate: string; readonly effectiveFromLocalTime: string }[],
  timeZone: string,
) =>
  rules.length === sessions.length &&
  rules.every((rule, index) => {
    const session = sessions[index]
    const cutoff = resolveSessionRuleCutoffEpochMs(rule.sessionDate, rule.effectiveFromLocalTime, timeZone)
    return (
      session?.date === rule.sessionDate &&
      Option.isSome(cutoff) &&
      cutoff.value > Date.parse(session.openAt) &&
      cutoff.value < Date.parse(session.closeAt)
    )
  })

/** Materialize matched v13 offline replay inputs for JEV, INCUMBENT_JEV and SIZE_ONLY_JEV from authenticated control:bind artifacts. */
export const bindMatchedJevReplayInputs = (
  request: BindMatchedJevReplayInputsRequest,
): Result.Result<BoundMatchedJevReplayInputs, ControlStudyFailure> =>
  Result.gen(function* () {
    const pins = yield* Schema.decodeUnknownResult(UpstreamPinsSchema, strictParseOptions)(request.pins)
    const binding = yield* Schema.decodeUnknownResult(ControlStudyBindingSchema, strictParseOptions)(request.rawBinding)
    const boundInput = yield* Schema.decodeUnknownResult(
      ControlStudyInputSchema,
      strictParseOptions,
    )(request.rawBoundInput)
    const plan = yield* Schema.decodeUnknownResult(ControlStudyPlanSchema, strictParseOptions)(request.rawPlan)
    const opening = yield* Schema.decodeUnknownResult(ControlStudyOpeningSchema, strictParseOptions)(request.rawOpening)
    const spec = yield* Schema.decodeUnknownResult(MatchedJevReplaySpecSchema, strictParseOptions)(request.rawSpec)
    const { sourceReceipt } = request

    if (
      binding.inputSha256 !== pins.boundInputSha256 ||
      binding.planSha256 !== pins.planSha256 ||
      binding.openingSha256 !== pins.openingSha256 ||
      binding.sourceReceiptSha256 !== pins.sourceReceiptSha256 ||
      sourceReceipt.contentHash !== pins.sourceReceiptSha256
    )
      return yield* fail(
        'Upstream control:bind receipt pins differ from the supplied plan, opening, input or source receipt',
      )

    if (sourceReceipt.value.schemaVersion !== 'bayn.original-capture-replay-receipt.v2')
      return yield* fail(
        'Matched replay materialization requires a verified original-capture source receipt and source manifest',
      )

    const { study: controlStudy } = yield* prepareBoundControlStudy(
      plan,
      opening,
      boundInput.backtest.source,
      sourceReceipt,
    )
    if (!canonicalJsonEqualV1(boundInput, controlStudy.input))
      return yield* fail('Bound control:bind input differs from the pinned plan, physical opening and original source')

    const { retainedOpeningRisk } = yield* bindControlStudyOpeningRisk(
      opening,
      plan.candidate,
      plan.controlTemplate.backtest.build,
      pins.openingSha256,
      boundInput.backtest.interval.startAt,
    )

    if (
      boundInput.backtest.retainedOpeningRisk !== undefined &&
      !canonicalJsonEqualV1(boundInput.backtest.retainedOpeningRisk, retainedOpeningRisk)
    )
      return yield* fail('Bound control input retainedOpeningRisk differs from the pinned physical opening')

    const strategyBinding = yield* validateResearchStrategyBinding(spec.strategyBinding)
    if (
      strategyBinding.engine !== ResearchStrategyEngine.Jev ||
      !canonicalJsonEqualV1(spec.build, boundInput.backtest.build) ||
      spec.build.strategyBehaviorHash !== strategyBinding.strategy.behaviorHash ||
      spec.build.strategyParameterHash !== strategyBinding.strategy.parameterHash
    )
      return yield* fail('Matched replay spec must bind the exact compiled JEV_V44 strategy and physical opening build')

    if (
      !canonicalJsonEqualV1(spec.scenario.marketSources, boundInput.backtest.source.marketSources) ||
      !canonicalJsonEqualV1(spec.scenario.assumptions, boundInput.backtest.assumptions) ||
      !canonicalJsonEqualV1(spec.scenario.cadence, boundInput.backtest.cadence) ||
      spec.scenario.fractionalTrading !== boundInput.backtest.fractionalTrading ||
      spec.scenario.maximumCalls !== boundInput.backtest.inference.maximumCalls ||
      spec.scenario.jevInstructionsHash !== boundInput.backtest.jevInstructionsHash
    )
      return yield* fail('Shared native scenario differs from the pinned control:bind input')

    const specTariff = yield* registeredStrategyReplayInferenceTariff(
      spec.inferenceRateCard,
      boundInput.backtest.interval,
      strategyBinding,
    )
    const boundTariff = yield* registeredStrategyReplayInferenceTariff(
      boundInput.backtest.inference.costs,
      boundInput.backtest.interval,
      strategyBinding,
    )
    if (!canonicalJsonEqualV1(specTariff, boundTariff))
      return yield* fail('Matched replay inference tariff differs from the pinned control:bind tariff')

    const equityExecutionTape =
      request.equityExecutionTape === undefined
        ? undefined
        : yield* Schema.decodeUnknownResult(
            EquityExecutionTapeReferenceSchema,
            strictParseOptions,
          )(request.equityExecutionTape)
    if (spec.scenario.usesEquityExecutionTape !== (equityExecutionTape !== undefined))
      return yield* fail(
        spec.scenario.usesEquityExecutionTape
          ? 'Shared native scenario requires an independently pinned equity execution tape'
          : 'Shared native scenario forbids an equity execution tape',
      )

    let inferenceRecordingFileSha256: string | null = null
    let inference: typeof BacktestInputV13Schema.Type.inference
    if (spec.scenario.inferenceMode === 'measured-providers') {
      if (request.inferenceRecording !== undefined || boundInput.backtest.inference.mode !== 'measured-providers')
        return yield* fail('Measured-providers scenario cannot bind a retained inference recording')
      inference = {
        mode: 'measured-providers',
        models: boundInput.backtest.inference.models,
        inputDefinition: boundInput.backtest.inference.inputDefinition,
        costs: specTariff,
        maximumCalls: spec.scenario.maximumCalls,
      }
    } else if (request.inferenceRecording !== undefined) {
      inferenceRecordingFileSha256 = yield* Schema.decodeUnknownResult(Sha256Schema)(
        request.inferenceRecording.fileSha256,
      )
      const recording = yield* Schema.decodeUnknownResult(
        ReplayInferenceRecordingSchema,
        strictParseOptions,
      )(request.inferenceRecording.raw)
      const recordingHash = yield* canonicalHashV1Result(recording)
      yield* validateReplayInferenceRecording(recording, recordingHash)
      if (
        boundInput.backtest.inference.mode === 'retained-responses' &&
        boundInput.backtest.inference.recordingHash !== recordingHash
      )
        return yield* fail('Supplied retained inference recording differs from the bound control input')
      inference = {
        mode: 'retained-responses',
        models: boundInput.backtest.inference.models,
        inputDefinition: boundInput.backtest.inference.inputDefinition,
        costs: specTariff,
        maximumCalls: spec.scenario.maximumCalls,
        recordingHash,
        recording,
      }
    } else if (boundInput.backtest.inference.mode === 'retained-responses') {
      yield* validateReplayInferenceRecording(
        boundInput.backtest.inference.recording,
        boundInput.backtest.inference.recordingHash,
      )
      inference = {
        mode: 'retained-responses',
        models: boundInput.backtest.inference.models,
        inputDefinition: boundInput.backtest.inference.inputDefinition,
        costs: specTariff,
        maximumCalls: spec.scenario.maximumCalls,
        recordingHash: boundInput.backtest.inference.recordingHash,
        recording: boundInput.backtest.inference.recording,
      }
    } else {
      return yield* fail('Retained-responses inference mode requires a pinned native inference recording')
    }

    const brokerSessions = controlStudy.prepared.brokerSessions
    if (
      !coversSessionsWithInteriorCutoff(
        brokerSessions,
        spec.entrySizingControl.sessions,
        spec.entrySizingControl.timeZone,
      )
    )
      return yield* fail('Frozen entry sizing control must cover every regular session with an interior cutoff')
    if (
      !coversSessionsWithInteriorCutoff(
        brokerSessions,
        spec.freshAnchorControl.sessions.map((sessionDate) => ({
          sessionDate,
          effectiveFromLocalTime: spec.freshAnchorControl.effectiveFromLocalTime,
        })),
        spec.freshAnchorControl.timeZone,
      )
    )
      return yield* fail('Frozen fresh-anchor control must cover every regular session with an interior cutoff')

    if (
      spec.replicates !== undefined &&
      new Set([
        spec.replicates[MatchedJevReplayArm.Candidate],
        spec.replicates[MatchedJevReplayArm.Incumbent],
        spec.replicates[MatchedJevReplayArm.SizeOnly],
      ]).size !== matchedJevReplayArms.length
    )
      return yield* fail('Explicit arm replicate labels must be distinct across all three arms')

    const {
      schemaVersion: _v11Version,
      policy: _v11Policy,
      replicate: _v11Replicate,
      inference: _v11Inference,
      latencyStress: _v11LatencyStress,
      entrySizingControl: _v11Sizing,
      freshAnchorControl: _v11Fresh,
      equityExecutionTape: _v11Tape,
      retainedOpeningRisk: _v11OpeningRisk,
      ...sharedBacktestFields
    } = boundInput.backtest

    const sharedV13Base = {
      ...sharedBacktestFields,
      schemaVersion: 'bayn.backtest.v13' as const,
      latencyStress: null,
      strategyBinding,
      alphaBaselinePreparations: [] as const,
      regularSessionReporting: true as const,
      inference,
      retainedOpeningRisk,
      ...(equityExecutionTape === undefined ? {} : { equityExecutionTape }),
    }

    const materializeArm = (arm: MatchedJevReplayArm) =>
      Result.gen(function* () {
        const policy = arm === MatchedJevReplayArm.Candidate ? JevResearchPolicy.Candidate : JevResearchPolicy.Incumbent
        const replicate = spec.replicates?.[arm] ?? boundInput.backtest.replicate
        const candidateInput = {
          ...sharedV13Base,
          policy,
          replicate,
          ...(arm === MatchedJevReplayArm.Candidate ? { freshAnchorControl: spec.freshAnchorControl } : {}),
          ...(arm === MatchedJevReplayArm.SizeOnly ? { entrySizingControl: spec.entrySizingControl } : {}),
        }
        const decoded = yield* Schema.decodeUnknownResult(BacktestInputV13Schema, strictParseOptions)(candidateInput)
        const prepared = yield* prepareBacktest(decoded, sourceReceipt)
        if (prepared.input.schemaVersion !== 'bayn.backtest.v13' || prepared.openingRisk === undefined)
          return yield* fail(`${arm} did not produce a v13 prepared replay with retained opening risk`)
        const reproduced = yield* reproduceRegisteredJevBacktest(
          prepared.input,
          sourceReceipt,
          strategyBinding.parameters,
        )
        if (
          prepared.runId !== reproduced.runId ||
          reproduced.openingRisk === undefined ||
          !canonicalJsonEqualV1(prepared.input, reproduced.input) ||
          !canonicalJsonEqualV1(prepared.openingRisk, reproduced.openingRisk) ||
          !canonicalJsonEqualV1(prepared.reportingWindows, reproduced.reportingWindows) ||
          !canonicalJsonEqualV1(prepared.policyIdentity, reproduced.policyIdentity) ||
          !canonicalJsonEqualV1(prepared.equityExecutionTapeScope, reproduced.equityExecutionTapeScope)
        )
          return yield* fail(`${arm} production preparation differs from registered Jev reproduction`)

        const comparisonInput = backtestComparisonInput(prepared.input)
        if (comparisonInput.schemaVersion !== 'bayn.backtest.v13')
          return yield* fail(`${arm} comparison input did not preserve bayn.backtest.v13`)
        const comparisonInputHash = yield* canonicalHashV1Result(comparisonInput)
        const {
          build: _build,
          policy: _policy,
          strategyBinding: _binding,
          inference: _inference,
          entrySizingControl: _entrySizing,
          freshAnchorControl: _freshAnchor,
          ...commonCut
        } = comparisonInput
        const commonCutHash = yield* canonicalHashV1Result(commonCut)
        return {
          bound: {
            arm,
            file: matchedJevReplayArmFileName[arm],
            policy,
            input: prepared.input,
            runId: prepared.runId,
            comparisonInputHash,
            simulatedAccountId: prepared.identity.accountId,
            openingRiskPolicyHash: prepared.openingRisk.riskPolicyHash,
          } satisfies BoundMatchedJevReplayArm,
          commonCutHash,
          reportingWindows: prepared.reportingWindows,
          equityExecutionTapeScope: prepared.equityExecutionTapeScope,
        }
      })

    const candidate = yield* materializeArm(MatchedJevReplayArm.Candidate)
    const incumbent = yield* materializeArm(MatchedJevReplayArm.Incumbent)
    const sizeOnly = yield* materializeArm(MatchedJevReplayArm.SizeOnly)
    const all = [candidate, incumbent, sizeOnly] as const

    if (
      new Set(all.map((entry) => entry.bound.runId)).size !== matchedJevReplayArms.length ||
      new Set(all.map((entry) => entry.bound.simulatedAccountId)).size !== matchedJevReplayArms.length ||
      new Set(all.map((entry) => entry.bound.comparisonInputHash)).size !== matchedJevReplayArms.length ||
      candidate.commonCutHash !== incumbent.commonCutHash ||
      candidate.commonCutHash !== sizeOnly.commonCutHash
    )
      return yield* fail('Materialized arms failed matched common-cut or distinct run-identity verification')

    return {
      upstream: {
        bindingSha256: pins.bindingSha256,
        boundInputSha256: pins.boundInputSha256,
        planSha256: pins.planSha256,
        openingSha256: pins.openingSha256,
        sourceReceiptSha256: pins.sourceReceiptSha256,
        specSha256: pins.specSha256,
        equityExecutionTape: equityExecutionTape ?? null,
        inferenceRecordingFileSha256,
      },
      strategyProtocolHash: strategyBinding.protocolHash,
      commonCutHash: candidate.commonCutHash,
      costObjective: boundInput.costObjective,
      allocatedDataCostPerSessionMicros: boundInput.backtest.allocatedDataCostPerSessionMicros,
      retainedOpeningRisk,
      reportingWindows: candidate.reportingWindows,
      equityExecutionTapeScope: candidate.equityExecutionTapeScope,
      arms: {
        [MatchedJevReplayArm.Candidate]: candidate.bound,
        [MatchedJevReplayArm.Incumbent]: incumbent.bound,
        [MatchedJevReplayArm.SizeOnly]: sizeOnly.bound,
      },
    }
  }).pipe(
    Result.mapError((cause) =>
      cause instanceof ControlStudyFailure
        ? cause
        : new ControlStudyFailure({ message: 'Cannot bind matched Jev replay inputs', cause }),
    ),
  )

const writePrivateSyncedFile = (filePath: string, text: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const file = yield* fs.open(filePath, { flag: 'wx', mode: 0o600 })
      yield* file.writeAll(new TextEncoder().encode(text))
      yield* file.sync
    }),
  )

/** Publish all three private arm files and atomically rename manifest.json last without overwriting existing output. */
export const writeMatchedJevReplayInputs = (outputPath: string, bound: BoundMatchedJevReplayInputs) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (yield* fs.exists(outputPath))
      return yield* new ControlStudyFailure({ message: 'Binding output already exists' })

    const serialized = matchedJevReplayArms.map((arm) => {
      const entry = bound.arms[arm]
      const text = `${JSON.stringify(entry.input, null, 2)}\n`
      return { entry, text, fileSha256: sha256(text) }
    })
    const armManifest = (arm: MatchedJevReplayArm) => {
      const match = serialized.find(({ entry }) => entry.arm === arm)
      if (match === undefined)
        return Effect.fail(new ControlStudyFailure({ message: `Missing serialized replay arm ${arm}` }))
      return Effect.succeed({
        arm: match.entry.arm,
        file: match.entry.file,
        fileSha256: match.fileSha256,
        policy: match.entry.policy,
        runId: match.entry.runId,
        comparisonInputHash: match.entry.comparisonInputHash,
        simulatedAccountId: match.entry.simulatedAccountId,
        openingRiskPolicyHash: match.entry.openingRiskPolicyHash,
        hasEntrySizingControl: match.entry.input.entrySizingControl !== undefined,
        hasFreshAnchorControl: match.entry.input.freshAnchorControl !== undefined,
      })
    }

    const manifest = yield* Schema.decodeUnknownEffect(
      MatchedJevReplayManifestSchema,
      strictParseOptions,
    )({
      schemaVersion: 'bayn.matched-jev-replay-inputs.v1',
      scope: 'OFFLINE_REPLAY_INPUT_MATERIALIZATION_ONLY',
      qualification: 'NOT_ASSESSED',
      promotionAuthority: 'NONE',
      claims: matchedJevReplayManifestClaims,
      upstream: bound.upstream,
      strategyProtocolHash: bound.strategyProtocolHash,
      commonCutHash: bound.commonCutHash,
      costObjective: bound.costObjective,
      allocatedDataCostPerSessionMicros: bound.allocatedDataCostPerSessionMicros,
      operatingExpensesStatus:
        bound.allocatedDataCostPerSessionMicros === null
          ? 'UNKNOWN'
          : 'DECLARED_ALLOCATION_PENDING_INVOICE_VERIFICATION',
      retainedOpeningRisk: bound.retainedOpeningRisk,
      reportingWindows: bound.reportingWindows,
      arms: {
        [MatchedJevReplayArm.Candidate]: yield* armManifest(MatchedJevReplayArm.Candidate),
        [MatchedJevReplayArm.Incumbent]: yield* armManifest(MatchedJevReplayArm.Incumbent),
        [MatchedJevReplayArm.SizeOnly]: yield* armManifest(MatchedJevReplayArm.SizeOnly),
      },
    })
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`
    const manifestSha256 = sha256(manifestText)

    yield* fs.makeDirectory(outputPath, { mode: 0o700 })
    for (const { entry, text } of serialized) {
      yield* writePrivateSyncedFile(path.join(outputPath, entry.file), text)
    }
    const temporaryManifest = path.join(outputPath, 'manifest.json.tmp')
    yield* writePrivateSyncedFile(temporaryManifest, manifestText)
    yield* fs.rename(temporaryManifest, path.join(outputPath, 'manifest.json'))
    return { outputPath, manifestSha256, manifest }
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof ControlStudyFailure
        ? cause
        : new ControlStudyFailure({ message: 'Cannot write matched Jev replay inputs', cause }),
    ),
  )
