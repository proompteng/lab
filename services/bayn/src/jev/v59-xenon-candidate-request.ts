import { BigDecimal, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { isRollingXenonMinute } from '../strategy/xenon-intraday-core/policy'
import { isFrozenEvidence } from '../immutable-evidence'
import { strictParseOptions } from '../schemas'
import { parseUtcMillis, utcInstantFromEpochMillis } from '../time'
import {
  computeXenonBoundedExcursionPrice,
  prewarmXenonCandidateChartBatch,
  renderXenonCandidateChart,
  type XenonCandidateChartInput,
} from './annotated-chart-renderer'
import type { VisualBar } from './chart-evidence'
import { JevContractError } from './contract'
import type { EntryInferenceMaterial } from './entry-inference-input'
import { isJevProtocolV60, usesXenonJevSystemOneFilter } from './protocol-features'
import { MarketContextSchema, verifyXenonMarketContextAgainstEvidence } from './xenon-market-context'
import { TapeContextSchema, tapeContextForCandidate, type XenonTapeContext } from './xenon-tape-context'
import { ObservedMarketSchema } from './xenon-observed-market'
import { usesReconciledXenonBaskets, usesXenonVetoes } from './protocol-schema'
import { ClosingBarsSchema, maximumUnverifiedGap, openingContextMinutes } from './xenon-history'
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'
import { PeerContextSchema } from './xenon-peer-context'
import { v59XenonJevPolicyHash, V59_XENON_ORDER_TAGS, type XenonFeatureInputs } from './v59-xenon-jev-questions'
import {
  buildV59XenonJevRequestCompact,
  type V59XenonJevRequest,
  type XenonQuestionSetVersion,
} from './v59-xenon-prompt'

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
  openingHistory: Schema.optionalKey(ClosingBarsSchema),
  visibleSessionVwap: Schema.Array(Schema.Finite.check(Schema.isGreaterThan(0))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(120),
  ),
  featureInputs: Schema.Struct({
    observedMarket: Schema.optionalKey(ObservedMarketSchema),
    marketContext: Schema.optionalKey(MarketContextSchema),
    tapeContext: Schema.optionalKey(TapeContextSchema),
    peerContext: Schema.optionalKey(PeerContextSchema),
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
  readonly jevRequest: V59XenonJevRequest
  readonly jevRequestHash: string
  readonly chartHash: string
  readonly policyHash: string
}

// Pure read-time memoization cache keyed ONLY by already-frozen EntryInferenceMaterial objects.
const frozenBuiltV59Requests = new WeakMap<object, BuiltV59XenonCandidateRequest>()

type XenonEvidenceInput = Pick<EntryInferenceMaterial, 'protocol' | 'chartSource' | 'numericalState'>

const positivePriceMicros = (value: number): bigint | undefined => {
  if (!Number.isFinite(value) || value <= 0) return undefined
  const scaledCheck = Math.round(value * 1_000_000)
  if (!Number.isSafeInteger(scaledCheck) || scaledCheck <= 0) return undefined
  const rounded = BigDecimal.round(BigDecimal.fromNumberUnsafe(value), { scale: 6, mode: 'half-ceil' })
  const micros = BigDecimal.scale(rounded, 6).value
  return micros > 0n && Number.isSafeInteger(Number(micros)) ? micros : undefined
}

const tapeContextEquals = (actual: XenonTapeContext, expected: XenonTapeContext): boolean =>
  actual.mediumWindowPath === expected.mediumWindowPath &&
  actual.shortWindowPath === expected.shortWindowPath &&
  actual.latestMoveVsVolatility === expected.latestMoveVsVolatility &&
  actual.priceRangeLocation === expected.priceRangeLocation &&
  actual.volumeParticipation === expected.volumeParticipation &&
  actual.windowCoverage === expected.windowCoverage &&
  actual.quoteBalance === expected.quoteBalance &&
  actual.latestPrintVsQuote === expected.latestPrintVsQuote

const extractXenonChartParameters = (
  input: XenonEvidenceInput,
): Result.Result<
  {
    readonly context: XenonV59CandidateNumericalContext
    readonly bars: readonly VisualBar[]
    readonly chartInput: XenonCandidateChartInput
    readonly questionSet: XenonQuestionSetVersion
  },
  JevContractError
> =>
  Result.gen(function* () {
    if (!usesXenonJevSystemOneFilter(input.protocol)) {
      return yield* Result.fail(
        new JevContractError({ message: 'Xenon v59 single-stage builder requires bayn.jev.protocol.v59' }),
      )
    }
    const questionSet: XenonQuestionSetVersion = isJevProtocolV60(input.protocol) ? 'v60' : 'v59'
    if (
      questionSet === 'v60' &&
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
    if (context.featureInputs.observedMarket !== undefined && !isV60PaperXenonProtocol(input.protocol)) {
      return yield* Result.fail(
        new JevContractError({ message: 'Observed market facts require bayn.jev.protocol.v60 PAPER' }),
      )
    }
    if (context.tag === 'P2_MID_MEGA' && context.featureInputs.observedMarket === undefined) {
      return yield* Result.fail(new JevContractError({ message: 'Midday megacaps require observed market facts' }))
    }
    if (
      context.featureInputs.marketContext !== undefined ||
      context.featureInputs.tapeContext !== undefined ||
      context.featureInputs.peerContext !== undefined
    ) {
      if (context.featureInputs.observedMarket === undefined)
        return yield* Result.fail(
          new JevContractError({ message: 'Market context requires an observed V60 PAPER entry' }),
        )
      const expectedMinute = context.tag.startsWith('P2_MID')
        ? isRollingXenonMinute(context.originatingMinute)
        : context.originatingMinute === (context.tag === 'F3_W1B_ETF' ? 29 : 1)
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
    const v60Chart = isV60PaperXenonProtocol(input.protocol)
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
      let previousOffset = Number.POSITIVE_INFINITY
      for (let i = 0; i < bars.length; i++) {
        const offset = bars[i]!.minuteBeforeWindowEnd
        if (offset > currentSpan) {
          return yield* Result.fail(new JevContractError({ message: 'Xenon v60 chart bar precedes session open' }))
        }
        if (!Number.isInteger(offset) || offset < 1 || offset >= previousOffset) {
          return yield* Result.fail(new JevContractError({ message: 'Xenon v60 chart bar timestamps are invalid' }))
        }
        previousOffset = offset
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
      if (context.featureInputs.marketContext !== undefined || context.featureInputs.tapeContext !== undefined) {
        const session = input.numericalState['session']
        const observedAt =
          typeof session === 'object' &&
          session !== null &&
          'observedAt' in session &&
          typeof session['observedAt'] === 'string'
            ? session['observedAt']
            : undefined
        const windowEndMs = parseUtcMillis(input.chartSource.windowEndAt)
        const lastBar = bars[bars.length - 1]!
        const iexLastOpenMicros = positivePriceMicros(lastBar.open)
        const iexLastCloseMicros = positivePriceMicros(lastBar.close)
        if (
          observedAt === undefined ||
          windowEndMs === undefined ||
          !Number.isSafeInteger(windowEndMs) ||
          windowEndMs % 60_000 !== 0 ||
          iexLastOpenMicros === undefined ||
          iexLastCloseMicros === undefined
        ) {
          return yield* Result.fail(
            new JevContractError({
              message: 'Observed supplemental context requires verified session timing and latest IEX bar evidence',
            }),
          )
        }
        const iexLastBarAtMs = windowEndMs - lastBar.minuteBeforeWindowEnd * 60_000
        if (
          context.featureInputs.marketContext !== undefined &&
          !verifyXenonMarketContextAgainstEvidence({
            marketContext: context.featureInputs.marketContext,
            side: context.side,
            symbol: input.chartSource.symbol,
            windowEndAt: input.chartSource.windowEndAt,
            observedAt,
            iexLastBarAtMs,
            iexLastOpenMicros,
            iexLastCloseMicros,
            webullContext: input.numericalState['webullContext'],
            macro: input.numericalState['macro'],
          })
        ) {
          return yield* Result.fail(
            new JevContractError({
              message: 'Market context differs from the verified supplemental or macro evidence',
            }),
          )
        }
        if (context.featureInputs.tapeContext !== undefined) {
          const expectedTapeContext = tapeContextForCandidate({
            symbol: input.chartSource.symbol,
            observedAt,
            windowEndAt: input.chartSource.windowEndAt,
            lastBarEventAt: utcInstantFromEpochMillis(iexLastBarAtMs),
            lastClose: lastBar.close,
            maximumQuoteAgeMs: input.protocol.maximumQuoteAgeMs,
            session,
            candidate: input.numericalState['candidate'],
          })
          if (!tapeContextEquals(context.featureInputs.tapeContext, expectedTapeContext)) {
            return yield* Result.fail(
              new JevContractError({ message: 'Tape context differs from the verified candidate evidence' }),
            )
          }
        }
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
          geometry: 'v60',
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
      candidate.protocol === undefined ||
      candidate.numericalState === undefined ||
      candidate.chartSource === undefined ||
      !Array.isArray(candidate.chartSource.bars)
    )
      continue
    const extracted = extractXenonChartParameters(candidate)
    if (Result.isFailure(extracted)) continue
    entries.push({ bars: extracted.success.bars, input: extracted.success.chartInput })
  }
  return prewarmXenonCandidateChartBatch(entries)
}

/**
 * Deterministically renders the `XENON_CANDIDATE` 4-bit indexed PNG chart and builds the
 * jaggedness-linted 12-question `jev-1.16.0` System One request from an `EntryInferenceMaterial`.
 */
export const buildV59XenonJevRequestFromEntryInput = (
  input: XenonEvidenceInput,
): Result.Result<BuiltV59XenonCandidateRequest, JevContractError> => {
  const frozen = isFrozenEvidence(input)
  if (frozen) {
    const cached = frozenBuiltV59Requests.get(input)
    if (cached !== undefined) return Result.succeed(cached)
  }
  return Result.gen(function* () {
    const { context, bars, chartInput, questionSet } = yield* extractXenonChartParameters(input)
    const rendered = yield* renderXenonCandidateChart(bars, chartInput)
    const features: XenonFeatureInputs = context.featureInputs
    const prepared = yield* buildV59XenonJevRequestCompact({
      features,
      pngBase64: rendered.dataBase64,
      pngHash: rendered.pngHash,
      questionSet,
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
