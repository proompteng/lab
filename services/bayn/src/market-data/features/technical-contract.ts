import { Result, Schema } from 'effect'
import { equityFeatureSegmentStartMs } from '../../equity-hours'
import { strictParseOptions } from '../../schemas'
import { newYorkDateFromEpochMillis } from '../../time'
import type { IntradayBar } from '../intraday/model'
import { compareIntradayInstants, intradayEquityClockSession, intradayInstantNanos } from '../intraday/time'
import {
  MarketFeatureFailure,
  MarketFeatureInputSchema,
  MarketFeatureSessionPolicy,
  RollingMarketFeatureMaterialSchema,
  RollingMarketFeatureSchema,
  featureBarContentHash,
  marketFeatureClockSkewAllowanceMs,
  marketFeatureHash,
} from './contract'
import { FeatureHashSchema, TechnicalFeatureValueSchema, TechnicalReadiness } from './feature-core'

export enum TechnicalFeatureContract {
  V1 = 'dorvud.technical-feature.v1',
}
export enum TechnicalFeatureDefinition {
  Indicators1m = 'dorvud.technical-indicators-1m.v2',
  Indicators1mV3 = 'dorvud.technical-indicators-1m.v3',
  Indicators1mV4 = 'dorvud.technical-indicators-1m.v4',
}
export const TECHNICAL_V4_MAX_ISOLATED_GAP_MINUTES = 1
export const TECHNICAL_V4_MAX_ISOLATED_GAPS_PER_SESSION = 30
export { TechnicalReadiness, TechnicalFeatureValueSchema } from './feature-core'

export const TechnicalMarketValuesSchema = Schema.Struct({
  ema12PriceMicros: TechnicalFeatureValueSchema,
  ema26PriceMicros: TechnicalFeatureValueSchema,
  macdPriceMicros: TechnicalFeatureValueSchema,
  macdSignalPriceMicros: TechnicalFeatureValueSchema,
  macdHistogramPriceMicros: TechnicalFeatureValueSchema,
  rsi14Micros: TechnicalFeatureValueSchema,
  bollingerMiddlePriceMicros: TechnicalFeatureValueSchema,
  bollingerUpperPriceMicros: TechnicalFeatureValueSchema,
  bollingerLowerPriceMicros: TechnicalFeatureValueSchema,
  weightedClose5mPriceMicros: TechnicalFeatureValueSchema,
  weightedCloseSessionPriceMicros: TechnicalFeatureValueSchema,
  vwap5mPriceMicros: TechnicalFeatureValueSchema,
  vwapSessionPriceMicros: TechnicalFeatureValueSchema,
  realizedVolatility60ReturnsPpm: TechnicalFeatureValueSchema,
})
export const TechnicalInputRevisionSumSchema = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9][0-9]*):(?:0|[1-9][0-9]*):(?:0|[1-9][0-9]*)$/),
)
export const TechnicalMarketFeatureMaterialSchema = Schema.Struct({
  ...RollingMarketFeatureMaterialSchema.fields,
  schemaVersion: Schema.Enum(TechnicalFeatureContract),
  definitionId: Schema.Enum(TechnicalFeatureDefinition),
  inputs: Schema.Array(MarketFeatureInputSchema).check(Schema.isMinLength(1), Schema.isMaxLength(390)),
  inputsDigest: Schema.optionalKey(FeatureHashSchema),
  inputCount: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 390 }))),
  inputRevisionSum: Schema.optionalKey(TechnicalInputRevisionSumSchema),
  suffixCount: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 390 }))),
  openAnchored: Schema.optionalKey(Schema.Boolean),
  maxGap: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 388 }))),
  vwapCarried: Schema.optionalKey(Schema.Boolean),
  barTraded: Schema.optionalKey(Schema.Boolean),
  values: TechnicalMarketValuesSchema,
})
export const TechnicalMarketFeatureSchema = Schema.Struct({
  ...RollingMarketFeatureSchema.fields,
  material: TechnicalMarketFeatureMaterialSchema,
})
export type TechnicalMarketFeature = typeof TechnicalMarketFeatureSchema.Type

export const technicalFeatureDefinitionMaterial = [
  TechnicalFeatureDefinition.Indicators1m,
  MarketFeatureSessionPolicy.IexClockSegments,
  'PT1M;IEX-clock-segments:08:00-09:30,09:30-16:00,16:00-17:00;canonical-session-recompute;no-synthetic-bars',
  'EMA:12,26;alpha:2/(n+1);seed:first-close;ready:12,26',
  'MACD:EMA12-EMA26;signal:9;seed:zero;ready:34',
  'RSI:14;gain-loss-alpha:1/14;seed:zero;ready:15;flat:0',
  'Bollinger:20;population-standard-deviation;2-sigma',
  'weighted-close:5m,session;source-VWAP:5m,session;zero-volume:unavailable',
  'volatility:60-log-returns;population-standard-deviation;not-annualized',
  'recursive-and-session:complete-from-open;rolling:contiguous-tail',
  'binary64-times-1000000-round-half-positive-infinity;safe-signed-integer-string',
  'RSI:percentage-point-micros;volatility:ratio-ppm;prices:micros',
  'bar-winner:ingestion-nanos,partition,offset;raw-content:binary64-hex-v1',
  `cross-host-clock-skew-ms:${marketFeatureClockSkewAllowanceMs}`,
]
export const technicalFeatureDefinitionMaterialV3 = [
  TechnicalFeatureDefinition.Indicators1mV3,
  MarketFeatureSessionPolicy.IexClockSegments,
  'PT1M;IEX-clock-segments:08:00-09:30,09:30-16:00,16:00-17:00;canonical-session-recompute;no-synthetic-bars',
  'EMA:12,26;alpha:2/(n+1);seed:first-close;ready:12,26',
  'MACD:EMA12-EMA26;signal:9;seed:zero;ready:34',
  'RSI:14;gain-loss-alpha:1/14;seed:zero;ready:15;flat:0',
  'Bollinger:20;population-standard-deviation;2-sigma',
  'weighted-close:5m,session;source-VWAP:5m,session;zero-volume:unavailable',
  'volatility:60-log-returns;population-standard-deviation;not-annualized',
  'recursive:reset-after-gap;session:complete-from-open;rolling:contiguous-tail',
  'binary64-times-1000000-round-half-positive-infinity;safe-signed-integer-string',
  'RSI:percentage-point-micros;volatility:ratio-ppm;prices:micros',
  'bar-winner:ingestion-nanos,partition,offset;raw-content:binary64-hex-v1',
  `cross-host-clock-skew-ms:${marketFeatureClockSkewAllowanceMs}`,
]
export const technicalFeatureDefinitionMaterialV4 = [
  TechnicalFeatureDefinition.Indicators1mV4,
  MarketFeatureSessionPolicy.IexClockSegments,
  'PT1M;IEX-clock-segments:08:00-09:30,09:30-16:00,16:00-17:00;canonical-session-recompute;no-synthetic-bars',
  'EMA:12,26;alpha:2/(n+1);seed:first-close;ready:12,26',
  'MACD:EMA12-EMA26;signal:9;seed:zero;ready:34',
  'RSI:14;gain-loss-alpha:1/14;seed:zero;ready:15;flat:0',
  'Bollinger:20;population-standard-deviation;2-sigma',
  'weighted-close:5m,session;source-VWAP:5m,session;zero-volume:unavailable',
  'volatility:60-log-returns;population-standard-deviation;not-annualized',
  `recursive:reset-after-gap;session:anchored-carry-forward-max-gap-${TECHNICAL_V4_MAX_ISOLATED_GAP_MINUTES}-max-missing-${TECHNICAL_V4_MAX_ISOLATED_GAPS_PER_SESSION};rolling:contiguous-tail`,
  'provenance:latest-input-plus-sha256-chain-digest-and-revision-sum',
  'binary64-times-1000000-round-half-positive-infinity;safe-signed-integer-string',
  'RSI:percentage-point-micros;volatility:ratio-ppm;prices:micros',
  'bar-winner:ingestion-nanos,partition,offset;raw-content:binary64-hex-v1',
  `cross-host-clock-skew-ms:${marketFeatureClockSkewAllowanceMs}`,
]
export const technicalEmptyInputsDigest = marketFeatureHash([])
export const technicalInputsDigest = (
  inputs: readonly (typeof MarketFeatureInputSchema.Type)[],
): Result.Result<string, MarketFeatureFailure> =>
  Result.gen(function* () {
    let acc = yield* technicalEmptyInputsDigest
    for (const item of inputs) {
      acc = yield* marketFeatureHash([acc, item])
    }
    return acc
  })
export const technicalInputRevisionTuple = (
  inputs: readonly (typeof MarketFeatureInputSchema.Type)[],
): readonly [bigint, bigint, bigint] => {
  let ingestionSum = 0n
  let partitionSum = 0n
  let offsetSum = 0n
  for (const item of inputs) {
    ingestionSum += BigInt(item.ingestionTimeNanos)
    partitionSum += BigInt(item.sourcePartition)
    offsetSum += BigInt(item.sourceOffset)
  }
  return [ingestionSum, partitionSum, offsetSum]
}
export const technicalInputRevisionSum = (inputs: readonly (typeof MarketFeatureInputSchema.Type)[]): string => {
  const [ingestionSum, partitionSum, offsetSum] = technicalInputRevisionTuple(inputs)
  return `${ingestionSum}:${partitionSum}:${offsetSum}`
}
export const parseTechnicalInputRevisionSum = (value: string): readonly [bigint, bigint, bigint] | null => {
  if (!/^(?:0|[1-9][0-9]*):(?:0|[1-9][0-9]*):(?:0|[1-9][0-9]*)$/.test(value)) return null
  const [ing, part, off] = value.split(':')
  if (ing === undefined || part === undefined || off === undefined) return null
  return [BigInt(ing), BigInt(part), BigInt(off)]
}
export const isTechnicalFeatureV4 = (feature: TechnicalMarketFeature): boolean =>
  feature.material.definitionId === TechnicalFeatureDefinition.Indicators1mV4
export const technicalFeatureInputCount = (feature: TechnicalMarketFeature): number =>
  feature.material.inputCount ?? feature.material.inputs.length
export const technicalFeatureRevisionTuple = (
  feature: TechnicalMarketFeature,
): readonly [bigint, bigint, bigint] | null =>
  isTechnicalFeatureV4(feature)
    ? feature.material.inputRevisionSum === undefined
      ? null
      : parseTechnicalInputRevisionSum(feature.material.inputRevisionSum)
    : technicalInputRevisionTuple(feature.material.inputs)

const expectedDefinitionHash = marketFeatureHash(technicalFeatureDefinitionMaterial)
const expectedDefinitionHashV3 = marketFeatureHash(technicalFeatureDefinitionMaterialV3)
const expectedDefinitionHashV4 = marketFeatureHash(technicalFeatureDefinitionMaterialV4)
const fail = (reason: MarketFeatureFailure['reason'], message: string, cause?: unknown) =>
  new MarketFeatureFailure({ reason, message, ...(cause === undefined ? {} : { cause }) })
const horizons: Record<
  keyof TechnicalMarketFeature['material']['values'],
  { count: number; recursive: boolean; session: boolean }
> = {
  ema12PriceMicros: { count: 12, recursive: true, session: false },
  ema26PriceMicros: { count: 26, recursive: true, session: false },
  macdPriceMicros: { count: 34, recursive: true, session: false },
  macdSignalPriceMicros: { count: 34, recursive: true, session: false },
  macdHistogramPriceMicros: { count: 34, recursive: true, session: false },
  rsi14Micros: { count: 15, recursive: true, session: false },
  bollingerMiddlePriceMicros: { count: 20, recursive: false, session: false },
  bollingerUpperPriceMicros: { count: 20, recursive: false, session: false },
  bollingerLowerPriceMicros: { count: 20, recursive: false, session: false },
  weightedClose5mPriceMicros: { count: 5, recursive: false, session: false },
  weightedCloseSessionPriceMicros: { count: 1, recursive: true, session: true },
  vwap5mPriceMicros: { count: 5, recursive: false, session: false },
  vwapSessionPriceMicros: { count: 1, recursive: true, session: true },
  realizedVolatility60ReturnsPpm: { count: 61, recursive: false, session: false },
}
const contiguous = (times: readonly bigint[]) =>
  times.every((time, index) => index === 0 || time - (times[index - 1] ?? time) === 60_000_000_000n)

const contiguousSuffixCount = (times: readonly bigint[]): number => {
  if (times.length === 0) return 0
  let suffixStart = times.length - 1
  while (suffixStart > 0 && times[suffixStart]! - times[suffixStart - 1]! === 60_000_000_000n) {
    suffixStart -= 1
  }
  return times.length - suffixStart
}

export const decodeTechnicalMarketFeature = (
  input: unknown,
): Result.Result<TechnicalMarketFeature, MarketFeatureFailure> =>
  Result.gen(function* () {
    const feature = yield* Schema.decodeUnknownResult(
      TechnicalMarketFeatureSchema,
      strictParseOptions,
    )(input).pipe(Result.mapError((cause) => fail('schema', 'Invalid technical feature message', cause)))
    const { material } = feature
    const isV3 = material.definitionId === TechnicalFeatureDefinition.Indicators1mV3
    const isV4 = material.definitionId === TechnicalFeatureDefinition.Indicators1mV4
    const expectedHash = isV4
      ? yield* expectedDefinitionHashV4
      : isV3
        ? yield* expectedDefinitionHashV3
        : yield* expectedDefinitionHash
    if (material.definitionHash !== expectedHash)
      return yield* Result.fail(fail('identity', 'Unknown technical feature definition'))
    const hasAnyV4Field =
      material.inputsDigest !== undefined ||
      material.inputCount !== undefined ||
      material.inputRevisionSum !== undefined ||
      material.suffixCount !== undefined ||
      material.openAnchored !== undefined ||
      material.maxGap !== undefined ||
      material.vwapCarried !== undefined ||
      material.barTraded !== undefined
    if (!isV4 && hasAnyV4Field)
      return yield* Result.fail(fail('schema', 'Unexpected v4 provenance fields in legacy technical feature'))
    if (isV4) {
      if (
        material.inputsDigest === undefined ||
        material.inputCount === undefined ||
        material.inputRevisionSum === undefined ||
        material.suffixCount === undefined ||
        material.openAnchored === undefined ||
        material.maxGap === undefined ||
        material.vwapCarried === undefined ||
        material.barTraded === undefined ||
        material.inputs.length !== 1
      )
        return yield* Result.fail(fail('schema', 'Missing required v4 provenance fields or invalid inputs length'))
    }
    if (feature.featureId !== (yield* marketFeatureHash(material)))
      return yield* Result.fail(fail('hash', 'Technical feature identity differs from content'))
    if (
      material.windowStartMs % 60_000 !== 0 ||
      material.windowEndMs % 60_000 !== 0 ||
      material.windowEndMs <= material.windowStartMs ||
      material.windowEndMs - material.windowStartMs > 390 * 60_000 ||
      newYorkDateFromEpochMillis(material.windowStartMs) !== material.sessionDate ||
      material.windowStartMs !== equityFeatureSegmentStartMs(material.windowEndMs - 1) ||
      feature.computedAtMs + marketFeatureClockSkewAllowanceMs < material.windowEndMs
    )
      return yield* Result.fail(fail('window', 'Invalid technical session window or computation time'))
    const start = BigInt(material.windowStartMs) * 1_000_000n
    const end = BigInt(material.windowEndMs) * 1_000_000n
    let previous = start - 60_000_000_000n
    const coordinates = new Set<string>(),
      topics = new Set<string>()
    const times: bigint[] = []
    for (const reference of material.inputs) {
      const time = BigInt(reference.eventTimeNanos),
        ingestion = BigInt(reference.ingestionTimeNanos)
      const coordinate = `${reference.sourceTopic}:${reference.sourcePartition}:${reference.sourceOffset}`
      if (
        time < start ||
        time >= end ||
        time <= previous ||
        time % 60_000_000_000n !== 0n ||
        ingestion + BigInt(marketFeatureClockSkewAllowanceMs) * 1_000_000n < time + 60_000_000_000n ||
        ingestion > BigInt(feature.computedAtMs + marketFeatureClockSkewAllowanceMs) * 1_000_000n + 999_999n ||
        reference.sourcePartition > 2_147_483_647 ||
        BigInt(reference.sourceOffset) > 9_223_372_036_854_775_807n ||
        coordinates.has(coordinate)
      )
        return yield* Result.fail(fail('input', 'Invalid technical input order, availability or provenance'))
      coordinates.add(coordinate)
      topics.add(reference.sourceTopic)
      times.push(time)
      previous = time
    }
    if (topics.size !== 1 || previous !== end - 60_000_000_000n)
      return yield* Result.fail(
        fail('input', 'Technical inputs must end at the declared window and use one source topic'),
      )
    const elapsedMinutes = (material.windowEndMs - material.windowStartMs) / 60_000
    let complete: boolean
    let contiguousSuffixLength: number
    let v4SessionContinuous = false
    let v4MissingMinutes = 0
    let v4CurrentMinuteTraded = false
    let v4SessionVwapCarriedForward = false
    if (isV4) {
      const inputsDigest = material.inputsDigest!
      const inputCount = material.inputCount!
      const inputRevisionSum = material.inputRevisionSum!
      const suffixCount = material.suffixCount!
      const openingAnchored = material.openAnchored!
      const maxGap = material.maxGap!
      const carriedForward = material.vwapCarried!
      const currentTraded = material.barTraded!
      if (inputCount < 1 || inputCount > elapsedMinutes || suffixCount < 1 || suffixCount > inputCount || maxGap < 0)
        return yield* Result.fail(fail('input', 'Invalid v4 technical session coverage bounds'))
      const parsedRevSum = parseTechnicalInputRevisionSum(inputRevisionSum)
      const latestInput = material.inputs[0]!
      if (parsedRevSum === null) return yield* Result.fail(fail('input', 'Invalid v4 inputRevisionSum'))
      const [sumIng, sumPart, sumOff] = parsedRevSum
      const latestIng = BigInt(latestInput.ingestionTimeNanos)
      const latestPart = BigInt(latestInput.sourcePartition)
      const latestOff = BigInt(latestInput.sourceOffset)
      const priorCount = BigInt(inputCount - 1)
      const minPriorIng = BigInt(material.windowStartMs + 60_000 - marketFeatureClockSkewAllowanceMs) * 1_000_000n
      const maxPriorIng = BigInt(feature.computedAtMs + marketFeatureClockSkewAllowanceMs) * 1_000_000n + 999_999n
      if (
        sumIng < latestIng + priorCount * minPriorIng ||
        sumIng > latestIng + priorCount * maxPriorIng ||
        sumPart < latestPart ||
        sumPart > latestPart + priorCount * 2_147_483_647n ||
        sumOff < latestOff ||
        sumOff > latestOff + priorCount * 9_223_372_036_854_775_807n
      )
        return yield* Result.fail(fail('input', 'Invalid v4 inputRevisionSum bounds'))
      const missingMinutes = elapsedMinutes - inputCount
      if (missingMinutes === 0) {
        if (!openingAnchored || suffixCount !== inputCount || maxGap !== 0)
          return yield* Result.fail(fail('input', 'Inconsistent v4 complete session coverage'))
      } else if (openingAnchored) {
        if (inputCount < 2 || maxGap < 1 || maxGap > missingMinutes || suffixCount > inputCount - 1)
          return yield* Result.fail(fail('input', 'Inconsistent v4 anchored gapped coverage'))
      } else {
        if (maxGap > missingMinutes - 1 || !(maxGap === 0 ? suffixCount === inputCount : suffixCount <= inputCount - 1))
          return yield* Result.fail(fail('input', 'Inconsistent v4 unanchored session coverage'))
      }
      if (inputCount === 1) {
        if (inputsDigest !== (yield* technicalInputsDigest(material.inputs)))
          return yield* Result.fail(fail('hash', 'v4 single-input digest mismatch'))
        if (inputRevisionSum !== technicalInputRevisionSum(material.inputs))
          return yield* Result.fail(fail('input', 'v4 single-input revision sum mismatch'))
      }
      contiguousSuffixLength = suffixCount
      complete = missingMinutes === 0 && openingAnchored
      v4SessionContinuous =
        openingAnchored &&
        maxGap <= TECHNICAL_V4_MAX_ISOLATED_GAP_MINUTES &&
        missingMinutes <= TECHNICAL_V4_MAX_ISOLATED_GAPS_PER_SESSION
      v4MissingMinutes = missingMinutes
      v4CurrentMinuteTraded = currentTraded
      v4SessionVwapCarriedForward = carriedForward
    } else {
      complete = times[0] === start && contiguous(times)
      contiguousSuffixLength = contiguousSuffixCount(times)
    }
    for (const name of Object.keys(horizons) as (keyof typeof horizons)[]) {
      const scalar = material.values[name],
        horizon = horizons[name]
      const expected =
        isV3 || isV4
          ? horizon.session
            ? (isV4 ? v4SessionContinuous : complete)
              ? TechnicalReadiness.Ready
              : TechnicalReadiness.Gap
            : contiguousSuffixLength >= horizon.count
              ? TechnicalReadiness.Ready
              : elapsedMinutes < horizon.count
                ? TechnicalReadiness.Warming
                : TechnicalReadiness.Gap
          : horizon.recursive && !complete
            ? TechnicalReadiness.Gap
            : times.length < horizon.count
              ? TechnicalReadiness.Warming
              : !contiguous(times.slice(-horizon.count))
                ? TechnicalReadiness.Gap
                : TechnicalReadiness.Ready
      const weighted = name.startsWith('weightedClose') || name.startsWith('vwap')
      if (
        (scalar.status === TechnicalReadiness.Ready) !== (scalar.value !== null) ||
        (scalar.status !== expected &&
          !(
            expected === TechnicalReadiness.Ready &&
            weighted &&
            (scalar.status === TechnicalReadiness.ZeroVolume ||
              (name.startsWith('vwap') && scalar.status === TechnicalReadiness.SourceMissing))
          )) ||
        (isV4 && v4CurrentMinuteTraded && weighted && scalar.status === TechnicalReadiness.ZeroVolume)
      )
        return yield* Result.fail(
          fail('input', 'Technical readiness differs from source coverage or value availability'),
        )
      if (scalar.value === null) continue
      const value = BigInt(scalar.value)
      const signed = [
        'macdPriceMicros',
        'macdSignalPriceMicros',
        'macdHistogramPriceMicros',
        'bollingerLowerPriceMicros',
      ].includes(name)
      if (
        value > BigInt(Number.MAX_SAFE_INTEGER) ||
        value < -BigInt(Number.MAX_SAFE_INTEGER) ||
        (!signed && value < 0n) ||
        (name === 'rsi14Micros' && value > 100_000_000n)
      )
        return yield* Result.fail(fail('input', 'Technical value violates its numeric domain'))
    }
    if (isV4) {
      const expectedCarriedForward =
        material.values.vwapSessionPriceMicros.status === TechnicalReadiness.Ready &&
        (v4MissingMinutes > 0 || !v4CurrentMinuteTraded)
      if (v4SessionVwapCarriedForward !== expectedCarriedForward)
        return yield* Result.fail(fail('input', 'v4 sessionVwapCarriedForward differs from coverage'))
    }
    return feature
  })

const barMatchesMaterialIdentity = (
  bar: IntradayBar,
  material: TechnicalMarketFeature['material'],
  sourceTopic: string,
): boolean =>
  bar.provider === material.provider &&
  bar.feed === material.feed &&
  bar.delayClass === material.delayClass &&
  bar.universeId === material.universeId &&
  bar.universeSymbolHash === material.universeSymbolHash &&
  bar.symbol === material.symbol &&
  bar.marketSession === intradayEquityClockSession(bar.eventAt) &&
  bar.final &&
  bar.sourceTopic === sourceTopic

/**
 * Checks the raw decision window against producer provenance.
 * When `windowStartMs` is provided, every input inside `[windowStartMs, windowEndMs)` must match exactly.
 */
export const technicalFeatureMatchesBars = (
  feature: TechnicalMarketFeature,
  bars: readonly IntradayBar[],
  windowStartMs?: number,
): Result.Result<boolean, MarketFeatureFailure> =>
  Result.gen(function* () {
    const { material } = feature
    const ordered = bars.toSorted((left, right) => compareIntradayInstants(left.eventAt, right.eventAt))
    if (isTechnicalFeatureV4(feature)) {
      const latestInput = material.inputs[0]
      const { inputCount, inputRevisionSum, inputsDigest, suffixCount, openAnchored, maxGap, barTraded } = material
      const parsedRevSum = inputRevisionSum === undefined ? null : parseTechnicalInputRevisionSum(inputRevisionSum)
      if (
        latestInput === undefined ||
        material.inputs.length !== 1 ||
        inputCount === undefined ||
        inputRevisionSum === undefined ||
        parsedRevSum === null ||
        inputsDigest === undefined ||
        suffixCount === undefined ||
        openAnchored === undefined ||
        maxGap === undefined ||
        barTraded === undefined ||
        ordered.length === 0 ||
        ordered.length > inputCount
      )
        return false
      if (
        windowStartMs !== undefined &&
        (!Number.isSafeInteger(windowStartMs) ||
          windowStartMs % 60_000 !== 0 ||
          windowStartMs < material.windowStartMs ||
          windowStartMs >= material.windowEndMs)
      )
        return false
      const effectiveStartMs = windowStartMs ?? material.windowStartMs
      const effectiveStartNanos = BigInt(effectiveStartMs) * 1_000_000n
      const windowEndNanos = BigInt(material.windowEndMs) * 1_000_000n
      const orderedTimes: bigint[] = []
      let previousEvent = effectiveStartNanos - 60_000_000_000n
      let observedMaxGap = 0
      let windowSumIng = 0n
      let windowSumPart = 0n
      let windowSumOff = 0n
      for (const bar of ordered) {
        if (!barMatchesMaterialIdentity(bar, material, latestInput.sourceTopic)) return false
        const eventNanos = intradayInstantNanos(bar.eventAt)
        if (
          eventNanos < effectiveStartNanos ||
          eventNanos >= windowEndNanos ||
          eventNanos <= previousEvent ||
          eventNanos % 60_000_000_000n !== 0n
        )
          return false
        if (orderedTimes.length > 0) {
          const gapMinutes = Number((eventNanos - previousEvent) / 60_000_000_000n) - 1
          if (gapMinutes > maxGap) return false
          if (gapMinutes > observedMaxGap) observedMaxGap = gapMinutes
        }
        windowSumIng += intradayInstantNanos(bar.ingestedAt)
        windowSumPart += BigInt(bar.sourcePartition)
        windowSumOff += BigInt(bar.sourceOffset)
        orderedTimes.push(eventNanos)
        previousEvent = eventNanos
      }
      const lastBar = ordered.at(-1)
      if (
        lastBar === undefined ||
        latestInput.eventTimeNanos !== String(intradayInstantNanos(lastBar.eventAt)) ||
        latestInput.ingestionTimeNanos !== String(intradayInstantNanos(lastBar.ingestedAt)) ||
        latestInput.sourcePartition !== lastBar.sourcePartition ||
        latestInput.sourceOffset !== lastBar.sourceOffset ||
        latestInput.contentHash !== (yield* featureBarContentHash(lastBar)) ||
        lastBar.volume > 0 !== barTraded
      )
        return false
      const barsSuffix = contiguousSuffixCount(orderedTimes)
      if (windowStartMs !== undefined) {
        const priorMinutes = (windowStartMs - material.windowStartMs) / 60_000
        const windowMinutes = (material.windowEndMs - windowStartMs) / 60_000
        if (inputCount - ordered.length > priorMinutes) return false
        if (barsSuffix !== Math.min(suffixCount, windowMinutes)) return false
        if (windowStartMs === material.windowStartMs) {
          if (ordered.length !== inputCount) return false
          if (openAnchored !== (orderedTimes[0] === effectiveStartNanos)) return false
          if (observedMaxGap !== maxGap) return false
        }
      } else {
        const firstBarMs = Number(orderedTimes[0]! / 1_000_000n)
        const priorMinutes = (firstBarMs - material.windowStartMs) / 60_000
        const spanMinutes = (material.windowEndMs - firstBarMs) / 60_000
        if (inputCount - ordered.length > priorMinutes) return false
        if (barsSuffix !== Math.min(suffixCount, spanMinutes)) return false
      }
      const [sumIng, sumPart, sumOff] = parsedRevSum
      if (ordered.length === inputCount) {
        if (observedMaxGap !== maxGap) return false
        if (openAnchored !== (orderedTimes[0] === BigInt(material.windowStartMs) * 1_000_000n)) return false
        if (windowSumIng !== sumIng || windowSumPart !== sumPart || windowSumOff !== sumOff) return false
        const sessionInputs: (typeof MarketFeatureInputSchema.Type)[] = []
        for (const bar of ordered) {
          sessionInputs.push({
            eventTimeNanos: String(intradayInstantNanos(bar.eventAt)),
            ingestionTimeNanos: String(intradayInstantNanos(bar.ingestedAt)),
            sourceTopic: bar.sourceTopic,
            sourcePartition: bar.sourcePartition,
            sourceOffset: bar.sourceOffset,
            contentHash: yield* featureBarContentHash(bar),
          })
        }
        if ((yield* technicalInputsDigest(sessionInputs)) !== inputsDigest) return false
      } else {
        const priorCount = BigInt(inputCount - ordered.length)
        const minPriorIng = BigInt(material.windowStartMs + 60_000 - marketFeatureClockSkewAllowanceMs) * 1_000_000n
        const maxPriorIng = BigInt(feature.computedAtMs + marketFeatureClockSkewAllowanceMs) * 1_000_000n + 999_999n
        if (
          sumIng < windowSumIng + priorCount * minPriorIng ||
          sumIng > windowSumIng + priorCount * maxPriorIng ||
          sumPart < windowSumPart ||
          sumOff < windowSumOff
        )
          return false
      }
      return true
    }
    if (ordered.length === 0 || ordered.length > material.inputs.length) return false
    let references: typeof material.inputs
    if (windowStartMs !== undefined) {
      if (!Number.isSafeInteger(windowStartMs) || windowStartMs % 60_000 !== 0) return false
      const windowStartNanos = BigInt(windowStartMs) * 1_000_000n
      references = material.inputs.filter((input) => BigInt(input.eventTimeNanos) >= windowStartNanos)
      if (ordered.length !== references.length) return false
    } else {
      references = material.inputs.slice(-ordered.length)
    }
    for (const [index, bar] of ordered.entries()) {
      const reference = references[index]
      if (
        reference === undefined ||
        !barMatchesMaterialIdentity(bar, material, reference.sourceTopic) ||
        reference.eventTimeNanos !== String(intradayInstantNanos(bar.eventAt)) ||
        reference.ingestionTimeNanos !== String(intradayInstantNanos(bar.ingestedAt)) ||
        reference.sourcePartition !== bar.sourcePartition ||
        reference.sourceOffset !== bar.sourceOffset ||
        reference.contentHash !== (yield* featureBarContentHash(bar))
      )
        return false
    }
    return true
  })
