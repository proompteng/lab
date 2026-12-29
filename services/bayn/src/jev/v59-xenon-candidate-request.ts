import { Result, Schema } from 'effect'

import { type BaynFeatureFlags } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { isFrozenEvidence } from '../immutable-evidence'
import { strictParseOptions } from '../schemas'
import {
  computeXenonBoundedExcursionPrice,
  prewarmXenonCandidateChartBatch,
  renderXenonCandidateChart,
  type XenonCandidateChartInput,
} from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { JevContractError, type JevRequest } from './contract'
import type { EntryInferenceMaterial } from './entry-inference-input'
import { usesXenonJevSystemOneFilter } from './protocol-features'
import { usesXenonVetoes } from './protocol-schema'
import {
  bucketTapeContinuity,
  renderV59ContextV2CandidateRequest,
  v59ContextV2Policy,
  type V59ContextV2TapeContinuity,
} from './v59-context-v2'
import { ClosingBarsSchema, maximumUnverifiedGap } from './xenon-history'
import { v59XenonJevPolicyHash, V59_XENON_ORDER_TAGS, type XenonFeatureInputs } from './v59-xenon-jev-questions'
import { buildV59XenonJevRequestCompact } from './v59-xenon-prompt'

const V59ContextV2WindowMetadataSchema = Schema.Struct({
  lookbackStartIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lookbackEndIndex: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  tapeContinuity: Schema.Literals(['COMPLETE_CONTINUOUS', 'MINOR_GAPS', 'SPARSE_GAPS']),
})

export const XenonV59CandidateNumericalContextSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.xenon-v59-candidate-context.v1'),
  contextVersion: Schema.optionalKey(Schema.Literal('v2')),
  v2Window: Schema.optionalKey(V59ContextV2WindowMetadataSchema),
  tag: Schema.Literals(V59_XENON_ORDER_TAGS),
  side: Schema.Literals(['LONG', 'SHORT']),
  stopBps: Schema.Finite.check(Schema.isGreaterThan(0)),
  entryPriceMicros: Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/)),
  stopPriceMicros: Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/)),
  lookbackStartMinute: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  lookbackEndMinute: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  originatingMinute: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  signalMinute: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  originatingBarCloseMicros: Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/)),
  openingHistory: Schema.optionalKey(ClosingBarsSchema),
  visibleSessionVwap: Schema.Array(Schema.Finite.check(Schema.isGreaterThan(0))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(120),
  ),
  featureInputs: Schema.Struct({
    symbol: Schema.NonEmptyString,
    tag: Schema.Literals(V59_XENON_ORDER_TAGS),
    side: Schema.Literals(['LONG', 'SHORT']),
    rawSignalValue: Schema.Finite,
    atr10Bps: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    volScale: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    dvol10Usd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    tobUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    spreadBps: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    wideRecovered: Schema.Boolean,
    stopBps: Schema.Finite.check(Schema.isGreaterThan(0)),
  }),
})

export type XenonV59CandidateNumericalContext = typeof XenonV59CandidateNumericalContextSchema.Type

const decodeXenonV59CandidateNumericalContext = Schema.decodeUnknownResult(
  XenonV59CandidateNumericalContextSchema,
  strictParseOptions,
)

export interface BuiltV59XenonCandidateRequest {
  readonly context: XenonV59CandidateNumericalContext
  readonly jevRequest: JevRequest
  readonly jevRequestHash: string
  readonly chartHash: string
  readonly policyHash: string
}

// Pure read-time memoization caches keyed ONLY by already-frozen EntryInferenceMaterial objects.
const frozenBuiltV59Requests = new WeakMap<object, BuiltV59XenonCandidateRequest>()
const frozenBuiltV59V2Requests = new WeakMap<object, BuiltV59XenonCandidateRequest>()

const resolveContextV2Window = (
  context: XenonV59CandidateNumericalContext,
  bars: readonly VisualBar[],
): Result.Result<
  {
    readonly lookbackStartIndex: number
    readonly lookbackEndIndex: number
    readonly tapeContinuity: V59ContextV2TapeContinuity
  },
  JevContractError
> => {
  if (context.v2Window !== undefined) {
    const { lookbackStartIndex, lookbackEndIndex, tapeContinuity } = context.v2Window
    if (lookbackStartIndex > lookbackEndIndex || lookbackEndIndex >= bars.length) {
      return Result.fail(new JevContractError({ message: 'Xenon v59 v2Window indices are out of bounds' }))
    }
    return Result.succeed({ lookbackStartIndex, lookbackEndIndex, tapeContinuity })
  }
  const barMinutes = bars.map((bar) => context.signalMinute - bar.minuteBeforeWindowEnd + 1)
  if (
    barMinutes.some(
      (minute, idx) =>
        !Number.isInteger(minute) ||
        minute < 0 ||
        minute > context.signalMinute ||
        (idx > 0 && minute <= barMinutes[idx - 1]!),
    )
  ) {
    return Result.fail(
      new JevContractError({ message: 'Xenon v59 v2 bars must have strictly increasing valid session minutes' }),
    )
  }
  const calendarWindowStartMinute = Math.max(
    0,
    context.signalMinute - v59ContextV2Policy.visibleWindowCalendarMinutes + 1,
  )
  const expectedVisibleBars = context.signalMinute - calendarWindowStartMinute + 1
  const missingVisibleBars = Math.max(0, expectedVisibleBars - bars.length)
  const effectiveLookbackStartMinute = Math.max(context.lookbackStartMinute, calendarWindowStartMinute)
  const lookbackStartIndex = barMinutes.findIndex((minute) => minute >= effectiveLookbackStartMinute)
  if (lookbackStartIndex < 0) {
    return Result.fail(new JevContractError({ message: 'Xenon v59 v2 window does not cover lookbackStartMinute' }))
  }
  let lookbackEndIndex = bars.length - 1
  for (let i = bars.length - 1; i >= lookbackStartIndex; i--) {
    if (barMinutes[i]! <= context.lookbackEndMinute) {
      lookbackEndIndex = i
      break
    }
  }
  const expectedLookbackBars = context.signalMinute - effectiveLookbackStartMinute + 1
  const presentLookbackBars = bars.length - lookbackStartIndex
  const missingLookbackBars = Math.max(0, expectedLookbackBars - presentLookbackBars)
  return Result.succeed({
    lookbackStartIndex,
    lookbackEndIndex,
    tapeContinuity: bucketTapeContinuity(
      missingLookbackBars,
      expectedLookbackBars,
      missingVisibleBars,
      expectedVisibleBars,
    ),
  })
}

const extractXenonChartParameters = (
  input: EntryInferenceMaterial,
  useContextV2 = false,
): Result.Result<
  {
    readonly context: XenonV59CandidateNumericalContext
    readonly useV2: boolean
    readonly visibleBars: readonly VisualBar[]
    readonly priorBars: readonly VisualBar[]
    readonly bars: readonly VisualBar[]
    readonly chartInput: XenonCandidateChartInput
    readonly v2Window?: {
      readonly lookbackStartIndex: number
      readonly lookbackEndIndex: number
      readonly tapeContinuity: V59ContextV2TapeContinuity
    }
  },
  JevContractError
> =>
  Result.gen(function* () {
    if (!usesXenonJevSystemOneFilter(input.protocol)) {
      return yield* Result.fail(
        new JevContractError({ message: 'Xenon v59 single-stage builder requires bayn.jev.protocol.v59' }),
      )
    }
    const rawContext = input.numericalState['xenonCandidate']
    const context = yield* decodeXenonV59CandidateNumericalContext(rawContext).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Xenon v59 candidate numerical context is invalid', cause }),
      ),
    )
    const bars = input.chartSource.bars
    if (bars.length < 1 || bars.length > 120) {
      return yield* Result.fail(
        new JevContractError({ message: 'Xenon v59 chart bars must contain between 1 and 120 bars' }),
      )
    }
    if (context.visibleSessionVwap.length !== bars.length) {
      return yield* Result.fail(
        new JevContractError({ message: 'Xenon v59 visibleSessionVwap length must match chartSource.bars length' }),
      )
    }
    if (context.featureInputs.symbol !== input.chartSource.symbol) {
      return yield* Result.fail(
        new JevContractError({ message: 'Xenon v59 featureInputs.symbol must match chartSource.symbol' }),
      )
    }
    if (context.featureInputs.tag !== context.tag || context.featureInputs.side !== context.side) {
      return yield* Result.fail(
        new JevContractError({ message: 'Xenon v59 featureInputs tag/side must match candidate context' }),
      )
    }
    if (context.lookbackEndMinute < context.lookbackStartMinute || context.lookbackEndMinute > context.signalMinute) {
      return yield* Result.fail(
        new JevContractError({ message: 'Xenon v59 lookback minutes are invalid for signalMinute' }),
      )
    }
    const useV2 = useContextV2 || context.contextVersion === 'v2'
    const v2Window = useV2 ? yield* resolveContextV2Window(context, bars) : undefined
    const windowStartMinute = useV2
      ? context.signalMinute - bars[0]!.minuteBeforeWindowEnd + 1
      : context.signalMinute - bars.length + 1
    if (!useV2 && context.lookbackStartMinute < windowStartMinute) {
      return yield* Result.fail(
        new JevContractError({
          message: 'Xenon v59 chart window does not cover signal lookbackStartMinute',
        }),
      )
    }
    const lookbackStartIndex = v2Window?.lookbackStartIndex ?? context.lookbackStartMinute - windowStartMinute
    const lookbackEndIndex = v2Window?.lookbackEndIndex ?? context.lookbackEndMinute - windowStartMinute
    const referencePrice = Number(context.entryPriceMicros) / 1_000_000
    const stopPrice = Number(context.stopPriceMicros) / 1_000_000
    const favorableExcursionPrice = computeXenonBoundedExcursionPrice(referencePrice, context.side, context.stopBps)
    const history = context.openingHistory
    if (
      ('equityPolicyHash' in input.protocol && usesXenonVetoes(input.protocol) && context.originatingMinute === 1) !==
      (history !== undefined)
    )
      return yield* Result.fail(
        new JevContractError({ message: 'Xenon opening history does not match the entry policy' }),
      )
    const firstBarOffset = useV2 ? bars[0]!.minuteBeforeWindowEnd : bars.length
    const prior =
      history?.map(([minutes, open, high, low, close, volume]) => ({
        minuteBeforeWindowEnd: firstBarOffset + minutes + 1,
        open,
        high,
        low,
        close,
        volume,
      })) ?? []
    const lastClose = prior.at(-1)?.close
    if (
      lastClose !== undefined &&
      (windowStartMinute !== 0 ||
        context.signalMinute > 3 ||
        Math.abs(bars[0]!.open - lastClose) >= maximumUnverifiedGap * lastClose)
    )
      return yield* Result.fail(new JevContractError({ message: 'Discontinuous Xenon opening chart' }))
    return {
      context,
      useV2,
      visibleBars: bars,
      priorBars: prior,
      bars: prior.length === 0 ? bars : [...prior, ...bars],
      chartInput: {
        referencePrice,
        ...(prior.length === 0 ? { vwapSeries: context.visibleSessionVwap } : { sessionStartIndex: prior.length }),
        direction: context.side,
        stopPrice,
        stopBps: context.stopBps,
        lookbackStartIndex: prior.length + lookbackStartIndex,
        lookbackEndIndex: prior.length + lookbackEndIndex,
        favorableExcursionPrice,
      },
      ...(v2Window === undefined ? {} : { v2Window }),
    }
  })

/**
 * Concurrently renders and caches `XENON_CANDIDATE` PNGs for a batch of v59 inputs.
 * Malformed or non-v59 entries are skipped so callers continue to enforce fail-closed validation.
 */
export const prewarmV59XenonChartBatch = (
  inputs: readonly unknown[],
  options?: { readonly featureFlags?: BaynFeatureFlags },
) => {
  const useV2Flag = options?.featureFlags?.xenonV59ContextChartV2 === true
  const entries: { readonly bars: readonly VisualBar[]; readonly input: XenonCandidateChartInput }[] = []
  for (const raw of inputs) {
    if (typeof raw !== 'object' || raw === null) continue
    if (isFrozenEvidence(raw) && (useV2Flag ? frozenBuiltV59V2Requests.has(raw) : frozenBuiltV59Requests.has(raw)))
      continue
    const candidate = raw as EntryInferenceMaterial
    if (
      candidate.protocol === undefined ||
      candidate.numericalState === undefined ||
      candidate.chartSource === undefined ||
      !Array.isArray(candidate.chartSource.bars)
    )
      continue
    const extracted = extractXenonChartParameters(candidate, useV2Flag)
    if (Result.isFailure(extracted) || extracted.success.useV2) continue
    entries.push({ bars: extracted.success.bars, input: extracted.success.chartInput })
  }
  return prewarmXenonCandidateChartBatch(entries)
}

/**
 * Deterministically renders the `XENON_CANDIDATE` 4-bit indexed PNG chart and builds the
 * jaggedness-linted 12-question `jev-1.16.0` System One request from an `EntryInferenceMaterial`.
 */
export const buildV59XenonJevRequestFromEntryInput = (
  input: EntryInferenceMaterial,
  options?: { readonly featureFlags?: BaynFeatureFlags },
): Result.Result<BuiltV59XenonCandidateRequest, JevContractError> => {
  const useV2Flag = options?.featureFlags?.xenonV59ContextChartV2 === true
  const frozen = isFrozenEvidence(input)
  if (frozen) {
    const cached = useV2Flag ? frozenBuiltV59V2Requests.get(input) : frozenBuiltV59Requests.get(input)
    if (cached !== undefined) return Result.succeed(cached)
  }
  return Result.gen(function* () {
    const extracted = yield* extractXenonChartParameters(input, useV2Flag)
    const { context, useV2, visibleBars, priorBars, bars, chartInput, v2Window } = extracted
    if (useV2 && v2Window !== undefined) {
      const renderedV2 = yield* renderV59ContextV2CandidateRequest({
        features: context.featureInputs,
        visibleBars,
        priorBars,
        visibleSessionVwap: context.visibleSessionVwap,
        lookbackStartIndex: v2Window.lookbackStartIndex,
        lookbackEndIndex: v2Window.lookbackEndIndex,
        tapeContinuity: v2Window.tapeContinuity,
      })
      const result: BuiltV59XenonCandidateRequest = Object.freeze({
        context,
        jevRequest: renderedV2.request,
        jevRequestHash: renderedV2.requestHash,
        chartHash: renderedV2.chartHash,
        policyHash: renderedV2.policyHash,
      })
      if (frozen) {
        frozenBuiltV59V2Requests.set(input, result)
        if (!useV2Flag) frozenBuiltV59Requests.set(input, result)
      }
      return result
    }
    const rendered = yield* renderXenonCandidateChart(bars, chartInput)
    const features: XenonFeatureInputs = context.featureInputs
    const prepared = yield* buildV59XenonJevRequestCompact({
      features,
      pngBase64: rendered.dataBase64,
      pngHash: rendered.pngHash,
    })
    const chartHash = yield* canonicalHashV1Result({
      schemaVersion: 'bayn.xenon-v59-chart-binding.v1',
      pngHash: rendered.pngHash,
      policyHash: v59XenonJevPolicyHash,
      assetKey: prepared.assetKey,
    }).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash Xenon v59 chart binding', cause })),
    )
    const result: BuiltV59XenonCandidateRequest = Object.freeze({
      context,
      jevRequest: prepared.request,
      jevRequestHash: prepared.requestHash,
      chartHash,
      policyHash: v59XenonJevPolicyHash,
    })
    if (frozen) {
      frozenBuiltV59Requests.set(input, result)
    }
    return result
  })
}
