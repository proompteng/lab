import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { isRollingXenonMinute } from '../strategy/xenon-intraday-core/policy'
import { requireIncumbentLeg } from './setups/incumbent-metadata'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { strictParseOptions } from '../schemas'
import {
  computeAnnotatedChartProjection,
  computeXenonBoundedExcursionPrice,
  prewarmXenonCandidateChartBatch,
  renderXenonCandidateChart,
  validateXenonCandidateChart,
  type AnnotatedChartProjection,
  type XenonCandidateChartInput,
} from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { JevContractError } from './contract'
import { V60SpreadAdmissionModeSchema } from './entry-economics'
import type { EntryInferenceMaterial } from './entry-inference-input'
import { isJevProtocolV62OrNewer, usesSetupPolicyBinding, usesXenonJevSystemOneFilter } from './protocol-features'
import { JevSetupProposalBindingSchema, hashXenonSetupProposal, verifyJevSetupProposalBinding } from './setup-binding'
import { incumbentXenonPolicyDescriptor } from './setups/incumbent-policy'
import type { AnySetupDefinition, CompiledServingPolicy } from './setups/types'
import { matchesObservedXenonEvidence, matchesV60EntrySemantics } from './v60-xenon-evidence'
import { XenonMarketContextAnySchema, isMarketContextWithBenchmarkTechnical } from './xenon-market-context'
import { XenonTapeContextAnySchema, isTapeContextWithOrderFlow } from './xenon-tape-context'
import { ObservedMarketSchema } from './xenon-observed-market'
import {
  isDormantV62XenonProtocol,
  usesReconciledXenonBaskets,
  usesXenonVetoes,
  xenonRuntimeQuestionSetForProtocol,
  type XenonRuntimeQuestionSetVersion,
} from './protocol-schema'
import {
  PriorSessionPricesSchema,
  ClosingBarsSchema,
  maximumUnverifiedGap,
  openingContextMinutes,
} from './xenon-history'
import { isPaperXenonV60OrNewerProtocol, isV60PaperXenonProtocol } from './xenon-rolling-flags'
import { PeerContextSchema } from './xenon-peer-context'
import { TaSignalsContextSchema } from './xenon-ta-signals'
import { WebullTapeContextSchema } from './xenon-webull-tape'
import {
  v59XenonJevPolicyHash,
  v60OrderFlowXenonJevPolicyHash,
  v60XenonJevPolicyHash,
  V59_XENON_ORDER_TAGS,
  type XenonChartScaleLayout,
  type XenonFeatureInputs,
} from './v59-xenon-jev-questions'
import {
  buildV59XenonJevRequestCompact,
  validateV59XenonJevStateCompact,
  type V59XenonJevRequest,
} from './v59-xenon-prompt'
import {
  buildV62XenonJevRequestCompact,
  v62XenonJevPolicyHash,
  validateV62XenonJevStateCompact,
} from './v62-xenon-prompt'

export const XenonV59CandidateNumericalContextSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.xenon-v59-candidate-context.v1'),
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
  priorSessionPrices: Schema.optionalKey(PriorSessionPricesSchema),
  openingHistory: Schema.optionalKey(ClosingBarsSchema),
  setupBinding: Schema.optionalKey(JevSetupProposalBindingSchema),
  visibleSessionVwap: Schema.Array(Schema.Finite.check(Schema.isGreaterThan(0))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(120),
  ),
  featureInputs: Schema.Struct({
    observedMarket: Schema.optionalKey(ObservedMarketSchema),
    marketContext: Schema.optionalKey(XenonMarketContextAnySchema),
    tapeContext: Schema.optionalKey(XenonTapeContextAnySchema),
    peerContext: Schema.optionalKey(PeerContextSchema),
    taSignals: Schema.optionalKey(TaSignalsContextSchema),
    webullTape: Schema.optionalKey(WebullTapeContextSchema),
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
    spreadAdmissionMode: Schema.optionalKey(V60SpreadAdmissionModeSchema),
    effectiveHoldMinutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    policyBaseHoldMinutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
})

export type XenonV59CandidateNumericalContext = typeof XenonV59CandidateNumericalContextSchema.Type

const decodeXenonV59CandidateNumericalContext = Schema.decodeUnknownResult(
  XenonV59CandidateNumericalContextSchema,
  strictParseOptions,
)

export interface BuiltV59XenonCandidateRequest {
  readonly context: XenonV59CandidateNumericalContext
  readonly jevRequest: V59XenonJevRequest
  readonly jevRequestHash: string
  readonly chartHash: string
  readonly policyHash: string
}

// Pure read-time memoization caches keyed ONLY by already-frozen EntryInferenceMaterial objects.
const frozenValidatedV59Inputs = new WeakSet<object>()
const frozenBuiltV59Requests = new WeakMap<object, BuiltV59XenonCandidateRequest>()
const frozenBuiltRetainedV60Requests = new WeakMap<object, BuiltV59XenonCandidateRequest>()
const frozenBuiltRetainedV60FocusedLegacyLegendRequests = new WeakMap<object, BuiltV59XenonCandidateRequest>()

const chartScaleLayoutForProjection = (
  projection: AnnotatedChartProjection,
  includeSplitScaleLegend: boolean,
): XenonChartScaleLayout | undefined =>
  includeSplitScaleLegend && projection.bracketPanel !== undefined
    ? {
        mode: 'split_bracket_inset',
        stopInMainPane: projection.stopPriceY !== null,
        targetInMainPane: projection.targetPriceY !== null,
      }
    : undefined

type XenonEvidenceInput = Pick<EntryInferenceMaterial, 'protocol' | 'chartSource' | 'numericalState' | 'funding'>

const extractXenonChartParameters = (
  input: XenonEvidenceInput,
  v60Geometry: 'v60_focused' | 'v60' = 'v60_focused',
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): Result.Result<
  {
    readonly context: XenonV59CandidateNumericalContext
    readonly bars: readonly VisualBar[]
    readonly chartInput: XenonCandidateChartInput
    readonly questionSet: XenonRuntimeQuestionSetVersion
  },
  JevContractError
> =>
  Result.gen(function* () {
    const isV62Protocol = isJevProtocolV62OrNewer(input.protocol)
    const isV62 = isDormantV62XenonProtocol(input.protocol)
    if (isV62Protocol && !isV62) {
      return yield* Result.fail(
        new JevContractError({
          message: 'Xenon v62 question set requires trusted bayn.jev.protocol.v62 policy binding',
        }),
      )
    }
    if (!usesXenonJevSystemOneFilter(input.protocol) && !isV62) {
      return yield* Result.fail(
        new JevContractError({ message: 'Xenon v59 single-stage builder requires bayn.jev.protocol.v59' }),
      )
    }
    const questionSet = xenonRuntimeQuestionSetForProtocol(input.protocol)
    const expectsOrderFlow = questionSet === 'v60_order_flow' || questionSet === 'v62'
    if (
      (questionSet === 'v60' || expectsOrderFlow) &&
      !('equityPolicyHash' in input.protocol && usesReconciledXenonBaskets(input.protocol))
    ) {
      return yield* Result.fail(
        new JevContractError({
          message: 'Xenon v60 question set requires trusted bayn.jev.protocol.v60 policy binding',
        }),
      )
    }
    const rawContext = input.numericalState['xenonCandidate']
    const context = yield* decodeXenonV59CandidateNumericalContext(rawContext).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Xenon v59 candidate numerical context is invalid', cause }),
      ),
    )
    if (context.featureInputs.tapeContext !== undefined) {
      if (isTapeContextWithOrderFlow(context.featureInputs.tapeContext) !== expectsOrderFlow) {
        return yield* Result.fail(
          new JevContractError({ message: `Xenon ${questionSet} rejects incompatible tapeContext schema` }),
        )
      }
    }
    if (context.featureInputs.marketContext !== undefined) {
      if (isMarketContextWithBenchmarkTechnical(context.featureInputs.marketContext) !== expectsOrderFlow) {
        return yield* Result.fail(
          new JevContractError({ message: `Xenon ${questionSet} rejects incompatible marketContext schema` }),
        )
      }
    }
    if (context.featureInputs.taSignals !== undefined && !expectsOrderFlow) {
      return yield* Result.fail(new JevContractError({ message: `Xenon ${questionSet} rejects taSignals context` }))
    }
    if (context.featureInputs.webullTape !== undefined && !expectsOrderFlow) {
      return yield* Result.fail(new JevContractError({ message: `Xenon ${questionSet} rejects webullTape context` }))
    }
    if (
      context.priorSessionPrices !== undefined &&
      (!expectsOrderFlow ||
        context.featureInputs.observedMarket === undefined ||
        (context.openingHistory !== undefined &&
          context.openingHistory.at(-1)?.[4] !== context.priorSessionPrices.close))
    ) {
      return yield* Result.fail(
        new JevContractError({ message: 'Prior session prices require consistent observed opening evidence' }),
      )
    }
    if (
      context.featureInputs.observedMarket !== undefined &&
      !isPaperXenonV60OrNewerProtocol(input.protocol) &&
      !isV62
    ) {
      return yield* Result.fail(
        new JevContractError({ message: 'Observed market facts require bayn.jev.protocol.v60 PAPER or newer' }),
      )
    }
    const candidateLeg = requireIncumbentLeg(context.tag)
    if (candidateLeg.requiresObservedFacts && context.featureInputs.observedMarket === undefined) {
      return yield* Result.fail(new JevContractError({ message: 'Midday megacaps require observed market facts' }))
    }
    if (
      context.featureInputs.marketContext !== undefined ||
      context.featureInputs.tapeContext !== undefined ||
      context.featureInputs.peerContext !== undefined ||
      context.featureInputs.taSignals !== undefined ||
      context.featureInputs.webullTape !== undefined
    ) {
      if (context.featureInputs.observedMarket === undefined)
        return yield* Result.fail(
          new JevContractError({ message: 'Market context requires an observed V60 PAPER entry' }),
        )
      const expectedMinute =
        candidateLeg.requiresOpeningWindowMinute === 'ROLLING'
          ? isRollingXenonMinute(context.originatingMinute)
          : context.originatingMinute === candidateLeg.requiresOpeningWindowMinute
      if (!expectedMinute)
        return yield* Result.fail(
          new JevContractError({ message: 'Supplemental facts require the matching observed Xenon window' }),
        )
    }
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
    const v60Chart = isPaperXenonV60OrNewerProtocol(input.protocol) || isV62
    const requiresSetupBinding = usesSetupPolicyBinding(input.protocol) || isV62
    if (requiresSetupBinding) {
      const protocolHash = yield* canonicalHashV1Result(input.protocol).pipe(
        Result.mapError(
          (cause) => new JevContractError({ message: 'Unable to hash protocol for setup binding', cause }),
        ),
      )
      const proposalHash = yield* hashXenonSetupProposal({
        symbol: input.chartSource.symbol,
        side: context.side,
        tag: context.tag,
        stopBps: context.stopBps,
        entryPriceMicros: context.entryPriceMicros,
        stopPriceMicros: context.stopPriceMicros,
        originatingMinute: context.originatingMinute,
        signalMinute: context.signalMinute,
        originatingBarCloseMicros: context.originatingBarCloseMicros,
      })
      const session = input.numericalState['session']
      const observedAt =
        typeof session === 'object' &&
        session !== null &&
        'observedAt' in session &&
        typeof session['observedAt'] === 'string'
          ? session['observedAt']
          : undefined
      yield* verifyJevSetupProposalBinding(
        context.setupBinding,
        {
          protocolHash,
          proposalHash,
          questionSetHash: questionSet === 'v62' ? v62XenonJevPolicyHash : v60OrderFlowXenonJevPolicyHash,
          symbol: input.chartSource.symbol,
          side: context.side,
          groupTag: context.tag,
          ...(observedAt === undefined ? {} : { availableAt: observedAt }),
          requestId: null,
          batchId: null,
        },
        servingPolicy,
      )
    } else if (context.setupBinding !== undefined) {
      return yield* Result.fail(
        new JevContractError({ message: 'Setup proposal binding requires a setup-policy-bound protocol' }),
      )
    }
    const hasV60SemanticFields =
      context.featureInputs.spreadAdmissionMode !== undefined ||
      context.featureInputs.effectiveHoldMinutes !== undefined ||
      context.featureInputs.policyBaseHoldMinutes !== undefined
    if (!v60Chart && hasV60SemanticFields) {
      return yield* Result.fail(
        new JevContractError({ message: 'V60 entry semantics fields require bayn.jev.protocol.v60 PAPER' }),
      )
    }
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
    if (v60Chart) {
      const windowStartMinute = Math.max(0, context.signalMinute - 119)
      if (context.lookbackStartMinute < windowStartMinute) {
        return yield* Result.fail(
          new JevContractError({
            message: 'Xenon v60 chart window does not cover signal lookbackStartMinute',
          }),
        )
      }
      const currentSpan = context.signalMinute + 1
      let firstInLookback = -1
      let lastInLookback = -1
      let previousOffset = 121
      for (let i = 0; i < bars.length; i++) {
        const offset = bars[i]?.minuteBeforeWindowEnd
        if (offset === undefined || !Number.isInteger(offset) || offset < 1 || offset >= previousOffset) {
          return yield* Result.fail(new JevContractError({ message: 'Xenon v60 chart bar timestamps are invalid' }))
        }
        previousOffset = offset
        if (offset > currentSpan) {
          return yield* Result.fail(new JevContractError({ message: 'Xenon v60 chart bar precedes session open' }))
        }
        const barMinute = currentSpan - offset
        if (barMinute >= context.lookbackStartMinute && barMinute <= context.lookbackEndMinute) {
          if (firstInLookback === -1) firstInLookback = i
          lastInLookback = i
        }
      }
      if (firstInLookback === -1 || lastInLookback === -1) {
        return yield* Result.fail(
          new JevContractError({ message: 'Xenon v60 chart contains no bars in lookback window' }),
        )
      }
      if (!matchesV60EntrySemantics(input, context)) {
        return yield* Result.fail(
          new JevContractError({ message: 'V60 entry economics, execution, or state semantics do not reproduce' }),
        )
      }
      if (
        context.featureInputs.observedMarket !== undefined &&
        (context.featureInputs.peerContext === undefined ||
          typeof input.funding !== 'object' ||
          input.funding === null ||
          !matchesObservedXenonEvidence(input, context))
      ) {
        return yield* Result.fail(
          new JevContractError({ message: 'Observed Xenon facts differ from the timestamped entry evidence' }),
        )
      }
      const prior =
        history?.map(([minutes, open, high, low, close, volume]) => ({
          minuteBeforeWindowEnd: currentSpan + minutes + 1,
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
          bars[0]!.minuteBeforeWindowEnd !== currentSpan ||
          Math.abs(bars[0]!.open - lastClose) >= maximumUnverifiedGap * lastClose)
      )
        return yield* Result.fail(new JevContractError({ message: 'Discontinuous Xenon opening chart' }))
      const windowMinutes =
        prior.length === 0
          ? Math.min(120, currentSpan)
          : Math.max(prior[0]!.minuteBeforeWindowEnd, currentSpan + openingContextMinutes + 1)
      return {
        context,
        questionSet,
        bars: prior.length === 0 ? bars : [...prior, ...bars],
        chartInput: {
          referencePrice,
          ...(prior.length === 0 ? { vwapSeries: context.visibleSessionVwap } : { sessionStartIndex: prior.length }),
          direction: context.side,
          stopPrice,
          stopBps: context.stopBps,
          lookbackStartIndex: prior.length + firstInLookback,
          lookbackEndIndex: prior.length + lastInLookback,
          favorableExcursionPrice,
          geometry: v60Geometry,
          windowMinutes,
          lookbackStartMinuteBeforeWindowEnd: currentSpan - context.lookbackStartMinute,
          lookbackEndMinuteBeforeWindowEnd: currentSpan - context.lookbackEndMinute,
        },
      }
    }
    const windowStartMinute = context.signalMinute - bars.length + 1
    if (context.lookbackStartMinute < windowStartMinute) {
      return yield* Result.fail(
        new JevContractError({
          message: 'Xenon v59 chart window does not cover signal lookbackStartMinute',
        }),
      )
    }
    const lookbackStartIndex = context.lookbackStartMinute - windowStartMinute
    const lookbackEndIndex = context.lookbackEndMinute - windowStartMinute
    const prior =
      history?.map(([minutes, open, high, low, close, volume]) => ({
        minuteBeforeWindowEnd: bars.length + minutes + 1,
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
      bars: prior.length === 0 ? bars : [...prior, ...bars],
      questionSet,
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
    }
  })

/**
 * Concurrently renders and caches `XENON_CANDIDATE` PNGs for a batch of v59 inputs.
 * Malformed or non-v59 entries are skipped so callers continue to enforce fail-closed validation.
 */
export const prewarmV59XenonChartBatch = (inputs: readonly unknown[]) => {
  const entries: { readonly bars: readonly VisualBar[]; readonly input: XenonCandidateChartInput }[] = []
  for (const raw of inputs) {
    if (typeof raw !== 'object' || raw === null) continue
    if (isFrozenEvidence(raw) && frozenBuiltV59Requests.has(raw)) continue
    const candidate = raw as EntryInferenceMaterial
    if (
      typeof candidate.protocol !== 'object' ||
      candidate.protocol === null ||
      typeof candidate.numericalState !== 'object' ||
      candidate.numericalState === null ||
      !Array.isArray(candidate.chartSource?.bars)
    )
      continue
    const extracted = extractXenonChartParameters(candidate)
    if (Result.isFailure(extracted)) continue
    entries.push({ bars: extracted.success.bars, input: extracted.success.chartInput })
  }
  return prewarmXenonCandidateChartBatch(entries)
}

const isDefaultIncumbentPolicy = (policy?: CompiledServingPolicy<AnySetupDefinition>): boolean =>
  policy === undefined || policy.policyVersionHash === incumbentXenonPolicyDescriptor.policyVersionHash

/**
 * Pure fail-closed validation of a Xenon `EntryInferenceMaterial` without rendering a PNG or
 * serializing a throwaway Jev request. Checks every protocol, v60 semantics, chart bound,
 * split-scale projection layout, state byte budget, and jaggedness rule enforced by
 * `buildV59XenonJevRequestFromEntryInput`.
 */
export const validateV59XenonEntryInput = (
  input: XenonEvidenceInput,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): Result.Result<void, JevContractError> => {
  const defaultPolicy = isDefaultIncumbentPolicy(servingPolicy)
  const frozen = isFrozenEvidence(input)
  if (defaultPolicy && frozen && (frozenValidatedV59Inputs.has(input) || frozenBuiltV59Requests.has(input))) {
    return Result.void
  }
  return Result.gen(function* () {
    const { context, bars, chartInput, questionSet } = yield* extractXenonChartParameters(
      input,
      'v60_focused',
      servingPolicy,
    )
    yield* validateXenonCandidateChart(bars, chartInput)
    const projection = computeAnnotatedChartProjection(bars, chartInput)
    const chartScaleLayout = chartScaleLayoutForProjection(projection, true)
    if (questionSet === 'v62') {
      yield* validateV62XenonJevStateCompact({
        features: context.featureInputs,
        signalMinute: context.signalMinute,
        ...(chartScaleLayout === undefined ? {} : { chartScaleLayout }),
      })
    } else {
      yield* validateV59XenonJevStateCompact({
        features: context.featureInputs,
        questionSet,
        signalMinute: context.signalMinute,
        ...(chartScaleLayout === undefined ? {} : { chartScaleLayout }),
      })
    }
    if (defaultPolicy && frozen) {
      frozenValidatedV59Inputs.add(input)
    }
  })
}

/**
 * Deterministically renders the `XENON_CANDIDATE` 4-bit indexed PNG chart and builds the
 * jaggedness-linted 12-question `jev-1.16.0` System One request from an `EntryInferenceMaterial`.
 */
const buildXenonJevRequestFromEntryInputWithGeometry = (
  input: XenonEvidenceInput,
  v60Geometry: 'v60_focused' | 'v60',
  cache: WeakMap<object, BuiltV59XenonCandidateRequest>,
  includeSplitScaleLegend = true,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): Result.Result<BuiltV59XenonCandidateRequest, JevContractError> => {
  const defaultPolicy = isDefaultIncumbentPolicy(servingPolicy)
  const frozen = isFrozenEvidence(input)
  if (defaultPolicy && frozen) {
    const cached = cache.get(input)
    if (cached !== undefined) return Result.succeed(cached)
  }
  return Result.gen(function* () {
    const { context, bars, chartInput, questionSet } = yield* extractXenonChartParameters(
      input,
      v60Geometry,
      servingPolicy,
    )
    const rendered = yield* renderXenonCandidateChart(bars, chartInput)
    const features: XenonFeatureInputs = context.featureInputs
    const chartScaleLayout = chartScaleLayoutForProjection(rendered.projection, includeSplitScaleLegend)
    const prepared =
      questionSet === 'v62'
        ? yield* buildV62XenonJevRequestCompact({
            features,
            pngBase64: rendered.dataBase64,
            pngHash: rendered.pngHash,
            verifiedChart: rendered,
            signalMinute: context.signalMinute,
            ...(chartScaleLayout === undefined ? {} : { chartScaleLayout }),
          })
        : yield* buildV59XenonJevRequestCompact({
            features,
            pngBase64: rendered.dataBase64,
            pngHash: rendered.pngHash,
            verifiedChart: rendered,
            questionSet,
            signalMinute: context.signalMinute,
            ...(chartScaleLayout === undefined ? {} : { chartScaleLayout }),
          })
    const policyHash =
      questionSet === 'v62'
        ? v62XenonJevPolicyHash
        : questionSet === 'v60_order_flow'
          ? v60OrderFlowXenonJevPolicyHash
          : questionSet === 'v60'
            ? v60XenonJevPolicyHash
            : v59XenonJevPolicyHash
    const chartHash = yield* canonicalHashV1Result({
      schemaVersion:
        questionSet === 'v62'
          ? 'bayn.xenon-v62-chart-binding.v1'
          : questionSet === 'v60_order_flow'
            ? 'bayn.xenon-v60-order-flow-chart-binding.v1'
            : questionSet === 'v60'
              ? 'bayn.xenon-v60-chart-binding.v1'
              : 'bayn.xenon-v59-chart-binding.v1',
      pngHash: rendered.pngHash,
      policyHash,
      assetKey: prepared.assetKey,
    }).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash Xenon v59 chart binding', cause })),
    )
    const result: BuiltV59XenonCandidateRequest = Object.freeze({
      context: freezeEvidence(context),
      jevRequest: prepared.request,
      jevRequestHash: prepared.requestHash,
      chartHash,
      policyHash,
    })
    if (defaultPolicy && frozen) {
      cache.set(input, result)
    }
    return result
  })
}

export const buildV59XenonJevRequestFromEntryInput = (
  input: XenonEvidenceInput,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): Result.Result<BuiltV59XenonCandidateRequest, JevContractError> =>
  buildXenonJevRequestFromEntryInputWithGeometry(input, 'v60_focused', frozenBuiltV59Requests, true, servingPolicy)

/**
 * Verifies retained historical V60 PAPER handoffs signed with the original unified `v60` chart geometry
 * and legacy 6-key `V59_XENON_CHART_LEGEND`. Never used for new live V60 requests.
 */
export const buildRetainedV60XenonJevRequestFromEntryInput = (
  input: XenonEvidenceInput,
): Result.Result<BuiltV59XenonCandidateRequest, JevContractError> => {
  if (!isV60PaperXenonProtocol(input.protocol)) {
    return Result.fail(
      new JevContractError({ message: 'Retained v60 geometry verification requires bayn.jev.protocol.v60 PAPER' }),
    )
  }
  return buildXenonJevRequestFromEntryInputWithGeometry(input, 'v60', frozenBuiltRetainedV60Requests, false)
}

/**
 * Verifies retained V60 PAPER handoffs signed with `v60_focused` geometry and the legacy 6-key
 * `V59_XENON_CHART_LEGEND` prior to split-scale legend documentation. Never used for new live V60 requests.
 */
export const buildRetainedV60FocusedLegacyLegendXenonJevRequestFromEntryInput = (
  input: XenonEvidenceInput,
): Result.Result<BuiltV59XenonCandidateRequest, JevContractError> => {
  if (!isV60PaperXenonProtocol(input.protocol)) {
    return Result.fail(
      new JevContractError({
        message: 'Retained v60_focused legacy legend verification requires bayn.jev.protocol.v60 PAPER',
      }),
    )
  }
  return buildXenonJevRequestFromEntryInputWithGeometry(
    input,
    'v60_focused',
    frozenBuiltRetainedV60FocusedLegacyLegendRequests,
    false,
  )
}
