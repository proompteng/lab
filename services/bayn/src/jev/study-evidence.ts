import { Result, Schema } from 'effect'

import {
  BaynFeatureFlagsSchema,
  formatRecordedEntryFeatureFlags,
  hasEnabledBaynFeatureFlag,
  RecordedEntryFeatureFlagsSchema,
  recordedEntryFeatureFlagsToSnapshot,
  type BaynFeatureFlags,
  type RecordedEntryFeatureFlags,
} from '../feature-flags/catalog'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { strictParseOptions } from '../schemas'
import {
  decodeJevBatchPlan,
  decodeJevBatchResult,
  JevBatchPlanSchema,
  JevBatchPlanVersion,
  JevCandidatePlanStatus,
  usableEntryBatchInferences,
  type JevBatchResult,
} from './batch'
import { JevContractError } from './contract'
import { selectJevEntryCandidates } from './decision'
import { JevObservationSchema, RetainedJevObservationSchema } from './observation-contract'
import { JevPurpose } from './portfolio'
import { jevEquityEntryCutoffMs } from './v47-equity-policy'
import {
  decodeRetainedJevBatchResult,
  reproduceRetainedJevTradingSignalBatchEvidence,
  retainedJevV38BatchInferencesAt,
  RetainedJevBatchPlanSchema,
} from './retained-jev-trading-signals'
import { recordedJevBatchPlanSignalOptions, reproduceJevTradingSignalBatchEvidence } from './trading-signals'
import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'

// Development studies read committed evidence; these unions never enter execution admission.
export const JevStudyObservationSchema = Schema.Union([JevObservationSchema, RetainedJevObservationSchema])
export const JevStudyBatchPlanSchema = Schema.Union([JevBatchPlanSchema, RetainedJevBatchPlanSchema])

export interface JevStudyBatchEvidenceOptions {
  readonly featureFlags?: RecordedEntryFeatureFlags | BaynFeatureFlags
}

const StudyEvidenceOptionsSchema = Schema.Struct({
  featureFlags: Schema.optionalKey(Schema.Union([RecordedEntryFeatureFlagsSchema, BaynFeatureFlagsSchema])),
})

const sameBaynFeatureFlags = (left: BaynFeatureFlags, right: BaynFeatureFlags): boolean =>
  Boolean(left.xenonTripleRisk) === Boolean(right.xenonTripleRisk) &&
  Boolean(left.xenonObservedRanking) === Boolean(right.xenonObservedRanking)

const toSnapshotFlags = (flags: RecordedEntryFeatureFlags | BaynFeatureFlags): BaynFeatureFlags =>
  'schemaVersion' in flags ? recordedEntryFeatureFlagsToSnapshot(flags) : flags

export const reproduceJevStudyBatchEvidence = (
  inputObservation: unknown,
  inputPlan: unknown,
  options?: JevStudyBatchEvidenceOptions,
) =>
  Result.gen(function* () {
    const validatedOptions =
      options === undefined
        ? undefined
        : yield* Schema.decodeUnknownResult(
            StudyEvidenceOptionsSchema,
            strictParseOptions,
          )(options).pipe(
            Result.mapError((cause) => new JevContractError({ message: 'Invalid study evidence options', cause })),
          )
    const explicitFlags =
      validatedOptions?.featureFlags === undefined ? undefined : toSnapshotFlags(validatedOptions.featureFlags)
    if (Schema.is(RetainedJevObservationSchema)(inputObservation)) {
      if (hasEnabledBaynFeatureFlag(explicitFlags))
        return yield* Result.fail(
          new JevContractError({ message: 'Entry feature flags apply only to V60 paper entry batches' }),
        )
      const { observation, plan } = yield* reproduceRetainedJevTradingSignalBatchEvidence(inputObservation, inputPlan)
      return { _tag: 'RETAINED_V38' as const, observation, plan }
    }
    const plan = yield* decodeJevBatchPlan(inputPlan).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Stored Jev batch plan is invalid', cause })),
    )
    const planFlags =
      plan.featureFlags === undefined ? undefined : recordedEntryFeatureFlagsToSnapshot(plan.featureFlags)
    if (planFlags !== undefined && explicitFlags !== undefined && !sameBaynFeatureFlags(explicitFlags, planFlags))
      return yield* Result.fail(new JevContractError({ message: 'Feature flags differ from the admitted batch' }))
    const effectiveFlags = explicitFlags ?? planFlags
    const signalOptions = recordedJevBatchPlanSignalOptions(plan, effectiveFlags)
    const current = yield* reproduceJevTradingSignalBatchEvidence(inputObservation, plan, signalOptions)
    if (
      hasEnabledBaynFeatureFlag(effectiveFlags) &&
      !(
        isPaperXenonV60OrNewerProtocol(current.observation.protocol) &&
        current.observation.portfolio.purpose === JevPurpose.Entry
      )
    )
      return yield* Result.fail(
        new JevContractError({ message: 'Entry feature flags apply only to V60 paper entry batches' }),
      )
    const recordedFeatureFlags = hasEnabledBaynFeatureFlag(effectiveFlags)
      ? formatRecordedEntryFeatureFlags(effectiveFlags)
      : undefined
    return {
      _tag: 'CURRENT' as const,
      ...current,
      ...(recordedFeatureFlags === undefined ? {} : { recordedFeatureFlags }),
      ...(signalOptions === undefined ? {} : { signalOptions }),
    }
  })

type StudyEvidence = Result.Result.Success<ReturnType<typeof reproduceJevStudyBatchEvidence>>

export const decodeJevStudyBatchResult = (source: StudyEvidence, input: unknown) =>
  source._tag === 'RETAINED_V38'
    ? decodeRetainedJevBatchResult(source.plan, input)
    : decodeJevBatchResult(source.plan, input)

export const jevStudyBatchInferencesAt = (source: StudyEvidence, result: JevBatchResult, now: number) =>
  source._tag === 'RETAINED_V38'
    ? retainedJevV38BatchInferencesAt(source.plan, result, now, JevBatchPlanVersion.V8)
    : usableEntryBatchInferences(source.plan, result, now, JevBatchPlanVersion.V8)

/** Only the historical study selection is returned, never an executable current target. */
export const selectRetainedJevStudyEntry = (
  source: Extract<StudyEvidence, { _tag: 'RETAINED_V38' }>,
  result: JevBatchResult,
  decidedAt: string,
) =>
  Result.gen(function* () {
    const { observation, plan } = source
    if (observation.portfolio.purpose !== JevPurpose.Entry)
      return yield* Result.fail(
        new JevContractError({ message: 'Retained study selection requires a flat entry observation' }),
      )
    const inferences = yield* retainedJevV38BatchInferencesAt(
      plan,
      result,
      Date.parse(decidedAt),
      JevBatchPlanVersion.V8,
    )
    const hours = observation.snapshot.manifest.calendar
    const session = isContinuousMarket(hours)
      ? undefined
      : hours.sessions.find((value) => value.date === observation.snapshot.manifest.sessionDate)
    const regularSession = isContinuousMarket(hours)
      ? undefined
      : regularEquitySessions(hours).find((value) => value.date === observation.snapshot.manifest.sessionDate)
    if (
      !isContinuousMarket(hours) &&
      (session === undefined ||
        regularSession === undefined ||
        Date.parse(decidedAt) >=
          Math.min(
            Date.parse(session.closeAt) - observation.protocol.entryCutoffMinutesBeforeClose * 60_000,
            jevEquityEntryCutoffMs(observation.protocol, regularSession),
          ))
    )
      return yield* Result.fail(
        new JevContractError({ message: 'Retained study decision is beyond its market cutoff' }),
      )
    const selection = yield* selectJevEntryCandidates(
      observation,
      inferences,
      plan.candidates.filter((candidate) => candidate.status === JevCandidatePlanStatus.Requested),
    )
    return { selectedSymbols: selection.selected.map(({ symbol }) => symbol) }
  })
