import { Result, Schema } from 'effect'
import { equityClockSession, equityFeatureSegmentStartMs } from '../../equity-hours'

import { canonicalHashV1Result, sha256 } from '../../hash'
import type { IntradayBar } from '../intraday/model'
import { intradayEquityClockSession, intradayInstantNanos } from '../intraday/time'
import { strictParseOptions, UtcInstantSchema } from '../../schemas'
import { newYorkDateFromEpochMillis } from '../../time'

export enum MarketFeatureContract {
  V1 = 'dorvud.market-feature.v1',
}
export enum MarketFeatureDefinition {
  ObservedPriceWindow = 'dorvud.observed-price-window.v2',
}
export enum MarketFeatureSessionPolicy {
  IexClockSegments = 'alpaca.iex-clock-segments.new-york.v2',
}

import { MarketFeatureFailure, MarketFeatureInputSchema, marketFeatureClockSkewAllowanceMs } from './feature-core'
export { MarketFeatureFailure, MarketFeatureInputSchema, marketFeatureClockSkewAllowanceMs } from './feature-core'

export const rollingFeatureDefinitionMaterial = [
  MarketFeatureDefinition.ObservedPriceWindow,
  MarketFeatureSessionPolicy.IexClockSegments,
  'PT30M-maximum-context;observed-completed-minutes;gaps-unfilled',
  'binary64-times-1000000-round-half-positive-infinity',
  'bar-winner:ingestion-nanos,partition,offset',
  'raw-content:binary64-hex-v1',
  `cross-host-clock-skew-ms:${marketFeatureClockSkewAllowanceMs}`,
]

const IntegerString = Schema.String.check(Schema.isPattern(/^(?:0|[1-9][0-9]*)$/))
const PositiveIntegerString = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/))
const Hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
const SafeInteger = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)
const Timestamp = SafeInteger.check(Schema.isLessThanOrEqualTo(253402300799999))
const Identity = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/))

export const RequiredMarketFeatureSchema = Schema.Struct({
  definitionId: Schema.Enum(MarketFeatureDefinition),
  definitionHash: Hash,
  windowStartAt: UtcInstantSchema,
  windowEndAt: UtcInstantSchema,
})

export const RollingMarketValuesSchema = Schema.Struct({
  referencePriceMicros: PositiveIntegerString,
  rangeHighPriceMicros: PositiveIntegerString,
  rangeLowPriceMicros: PositiveIntegerString,
  lastClosePriceMicros: PositiveIntegerString,
  totalVolumeMicros: IntegerString,
})
export const RollingMarketFeatureMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Enum(MarketFeatureContract),
  definitionId: Schema.Enum(MarketFeatureDefinition),
  definitionHash: Hash,
  provider: Schema.Literal('alpaca'),
  feed: Schema.Literal('iex'),
  delayClass: Schema.Literal('real_time_exchange_only'),
  universeId: Identity,
  universeSymbolHash: Hash,
  symbol: Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9.]{0,9}$/)),
  sessionDate: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)),
  sessionPolicy: Schema.Enum(MarketFeatureSessionPolicy),
  windowStartMs: Timestamp,
  windowEndMs: Timestamp,
  inputs: Schema.Array(MarketFeatureInputSchema).check(Schema.isMinLength(1), Schema.isMaxLength(30)),
  values: RollingMarketValuesSchema,
})
export const RollingMarketFeatureSchema = Schema.Struct({
  material: RollingMarketFeatureMaterialSchema,
  featureId: Hash,
  computedAtMs: Timestamp,
  producerRevision: Schema.String.check(Schema.isMinLength(1)),
})
export type RollingMarketFeature = typeof RollingMarketFeatureSchema.Type
export type RollingMarketValues = typeof RollingMarketValuesSchema.Type

const failure = (reason: MarketFeatureFailure['reason'], message: string, cause?: unknown) =>
  new MarketFeatureFailure({ reason, message, ...(cause === undefined ? {} : { cause }) })

export const marketFeatureHash = (value: unknown) =>
  canonicalHashV1Result(value).pipe(
    Result.mapError((cause) => failure('hash', 'feature content is not canonical', cause)),
  )

const canonicalMaterialKeys = [
  ...new Set([
    ...Object.keys(RollingMarketFeatureMaterialSchema.fields),
    ...Object.keys(MarketFeatureInputSchema.fields),
    ...Object.keys(RollingMarketValuesSchema.fields),
  ]),
].sort()

// Strict decoding below produces plain JSON with ASCII strings and finite integers.
// Native serialization with sorted schema keys preserves canonical v1 without revalidating every property.
const hashDecodedMaterial = (material: RollingMarketFeature['material']) =>
  Result.try({
    try: () => sha256(JSON.stringify(material, canonicalMaterialKeys)),
    catch: (cause) => failure('hash', 'decoded feature content could not be hashed', cause),
  })

const expectedDefinitionHash = marketFeatureHash(rollingFeatureDefinitionMaterial)

const rollingCacheLimit = 2048
const minuteSessionCache = new Map<number, ReturnType<typeof equityClockSession>>()
const minuteSegmentCache = new Map<number, number>()
const minuteNyDateCache = new Map<number, string>()

const cacheRemember = <K, V>(cache: Map<K, V>, key: K, value: V): V => {
  if (cache.size === rollingCacheLimit) {
    const oldest = cache.keys().next()
    if (oldest.done !== true) cache.delete(oldest.value)
  }
  cache.set(key, value)
  return value
}

const cachedMinuteSession = (minuteMs: number): ReturnType<typeof equityClockSession> => {
  const hit = minuteSessionCache.get(minuteMs)
  if (hit !== undefined) return hit
  return cacheRemember(minuteSessionCache, minuteMs, equityClockSession(new Date(minuteMs).toISOString()))
}

const cachedFeatureSegmentStartMs = (minuteMs: number): number => {
  const hit = minuteSegmentCache.get(minuteMs)
  if (hit !== undefined) return hit
  return cacheRemember(minuteSegmentCache, minuteMs, equityFeatureSegmentStartMs(minuteMs))
}

const cachedNyDate = (minuteMs: number): string => {
  const hit = minuteNyDateCache.get(minuteMs)
  if (hit !== undefined) return hit
  return cacheRemember(minuteNyDateCache, minuteMs, newYorkDateFromEpochMillis(minuteMs))
}

const hashPattern = /^[0-9a-f]{64}$/
const intPattern = /^(?:0|[1-9][0-9]*)$/
const posIntPattern = /^[1-9][0-9]*$/
const identityPattern = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/
const symbolPattern = /^[A-Z][A-Z0-9.]{0,9}$/
const datePattern = /^\d{4}-\d{2}-\d{2}$/
const maxTimestampMs = 253402300799999
const isPlainObj = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}
const isSafeTimestamp = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= maxTimestampMs

const tryFastDecodeRollingFeature = (value: unknown): RollingMarketFeature | undefined => {
  if (!isPlainObj(value) || Object.keys(value).length !== 4) return undefined
  const featureId = value['featureId']
  const computedAtMs = value['computedAtMs']
  const producerRevision = value['producerRevision']
  const material = value['material']
  if (
    typeof featureId !== 'string' ||
    !hashPattern.test(featureId) ||
    !isSafeTimestamp(computedAtMs) ||
    typeof producerRevision !== 'string' ||
    producerRevision.length === 0 ||
    !isPlainObj(material) ||
    Object.keys(material).length !== 15
  )
    return undefined
  if (
    material['schemaVersion'] !== MarketFeatureContract.V1 ||
    material['definitionId'] !== MarketFeatureDefinition.ObservedPriceWindow ||
    material['provider'] !== 'alpaca' ||
    material['feed'] !== 'iex' ||
    material['delayClass'] !== 'real_time_exchange_only' ||
    material['sessionPolicy'] !== MarketFeatureSessionPolicy.IexClockSegments
  )
    return undefined
  const definitionHash = material['definitionHash']
  const universeId = material['universeId']
  const universeSymbolHash = material['universeSymbolHash']
  const symbol = material['symbol']
  const sessionDate = material['sessionDate']
  const windowStartMs = material['windowStartMs']
  const windowEndMs = material['windowEndMs']
  const inputs = material['inputs']
  const values = material['values']
  if (
    typeof definitionHash !== 'string' ||
    !hashPattern.test(definitionHash) ||
    typeof universeId !== 'string' ||
    !identityPattern.test(universeId) ||
    typeof universeSymbolHash !== 'string' ||
    !hashPattern.test(universeSymbolHash) ||
    typeof symbol !== 'string' ||
    !symbolPattern.test(symbol) ||
    typeof sessionDate !== 'string' ||
    !datePattern.test(sessionDate) ||
    !isSafeTimestamp(windowStartMs) ||
    !isSafeTimestamp(windowEndMs) ||
    !Array.isArray(inputs) ||
    inputs.length < 1 ||
    inputs.length > 30 ||
    !isPlainObj(values) ||
    Object.keys(values).length !== 5
  )
    return undefined
  const referencePriceMicros = values['referencePriceMicros']
  const rangeHighPriceMicros = values['rangeHighPriceMicros']
  const rangeLowPriceMicros = values['rangeLowPriceMicros']
  const lastClosePriceMicros = values['lastClosePriceMicros']
  const totalVolumeMicros = values['totalVolumeMicros']
  if (
    typeof referencePriceMicros !== 'string' ||
    !posIntPattern.test(referencePriceMicros) ||
    typeof rangeHighPriceMicros !== 'string' ||
    !posIntPattern.test(rangeHighPriceMicros) ||
    typeof rangeLowPriceMicros !== 'string' ||
    !posIntPattern.test(rangeLowPriceMicros) ||
    typeof lastClosePriceMicros !== 'string' ||
    !posIntPattern.test(lastClosePriceMicros) ||
    typeof totalVolumeMicros !== 'string' ||
    !intPattern.test(totalVolumeMicros)
  )
    return undefined
  for (let i = 0; i < inputs.length; i++) {
    const inp = inputs[i]
    if (!isPlainObj(inp) || Object.keys(inp).length !== 6) return undefined
    const eventTimeNanos = inp['eventTimeNanos']
    const ingestionTimeNanos = inp['ingestionTimeNanos']
    const sourceTopic = inp['sourceTopic']
    const sourcePartition = inp['sourcePartition']
    const sourceOffset = inp['sourceOffset']
    const contentHash = inp['contentHash']
    if (
      typeof eventTimeNanos !== 'string' ||
      !intPattern.test(eventTimeNanos) ||
      typeof ingestionTimeNanos !== 'string' ||
      !intPattern.test(ingestionTimeNanos) ||
      typeof sourceTopic !== 'string' ||
      !identityPattern.test(sourceTopic) ||
      typeof sourcePartition !== 'number' ||
      !Number.isSafeInteger(sourcePartition) ||
      sourcePartition < 0 ||
      typeof sourceOffset !== 'string' ||
      !intPattern.test(sourceOffset) ||
      typeof contentHash !== 'string' ||
      !hashPattern.test(contentHash)
    )
      return undefined
  }
  return value as RollingMarketFeature
}

export const decodeRollingMarketFeature = (value: unknown): Result.Result<RollingMarketFeature, MarketFeatureFailure> =>
  Result.gen(function* () {
    const fast = tryFastDecodeRollingFeature(value)
    const feature =
      fast !== undefined
        ? fast
        : yield* Schema.decodeUnknownResult(RollingMarketFeatureSchema)(value, strictParseOptions).pipe(
            Result.mapError((cause) => failure('schema', 'invalid rolling feature message', cause)),
          )
    const { material } = feature
    const expectedDefinition = yield* expectedDefinitionHash
    if (material.definitionHash !== expectedDefinition)
      return yield* Result.fail(failure('identity', 'unknown rolling feature definition'))
    if (feature.featureId !== (yield* hashDecodedMaterial(material)))
      return yield* Result.fail(failure('hash', 'feature identity does not match its content'))
    if (
      material.windowStartMs % 60_000 !== 0 ||
      material.windowEndMs % 60_000 !== 0 ||
      material.windowEndMs <= material.windowStartMs ||
      material.windowEndMs - material.windowStartMs > 30 * 60_000 ||
      cachedMinuteSession(material.windowStartMs) === null ||
      cachedMinuteSession(material.windowEndMs - 60_000) === null ||
      cachedFeatureSegmentStartMs(material.windowStartMs) !==
        cachedFeatureSegmentStartMs(material.windowEndMs - 60_000) ||
      feature.computedAtMs + marketFeatureClockSkewAllowanceMs < material.windowEndMs ||
      cachedNyDate(material.windowStartMs) !== material.sessionDate ||
      cachedNyDate(material.windowEndMs - 60_000) !== material.sessionDate
    )
      return yield* Result.fail(failure('window', 'feature does not describe a bounded completed same-session window'))
    const coordinates = new Set<string>()
    const topics = new Set<string>()
    let previousEvent = BigInt(material.windowStartMs) * 1_000_000n - 1n
    for (const input of material.inputs) {
      if (BigInt(input.sourceOffset) > 9_223_372_036_854_775_807n || input.sourcePartition > 2_147_483_647)
        return yield* Result.fail(failure('input', 'feature input coordinates exceed the Kafka integer domain'))
      if (
        BigInt(input.eventTimeNanos) <= previousEvent ||
        BigInt(input.eventTimeNanos) < BigInt(material.windowStartMs) * 1_000_000n ||
        BigInt(input.eventTimeNanos) >= BigInt(material.windowEndMs) * 1_000_000n ||
        BigInt(input.eventTimeNanos) % 60_000_000_000n !== 0n ||
        BigInt(input.ingestionTimeNanos) + BigInt(marketFeatureClockSkewAllowanceMs) * 1_000_000n <
          BigInt(input.eventTimeNanos) + 60_000_000_000n ||
        BigInt(input.ingestionTimeNanos) >
          BigInt(feature.computedAtMs + marketFeatureClockSkewAllowanceMs) * 1_000_000n + 999_999n
      ) {
        return yield* Result.fail(
          failure('input', 'feature input is unordered, outside the window, premature, or unavailable at computation'),
        )
      }
      const coordinate = `${input.sourceTopic}:${input.sourcePartition}:${input.sourceOffset}`
      if (coordinates.has(coordinate))
        return yield* Result.fail(failure('input', 'feature repeats a source coordinate'))
      coordinates.add(coordinate)
      topics.add(input.sourceTopic)
      previousEvent = BigInt(input.eventTimeNanos)
    }
    if (previousEvent + 60_000_000_000n !== BigInt(material.windowEndMs) * 1_000_000n)
      return yield* Result.fail(failure('input', 'feature lacks the latest completed minute'))
    if (topics.size !== 1) return yield* Result.fail(failure('input', 'feature inputs mix source topics'))
    const values = material.values
    const prices = [
      values.referencePriceMicros,
      values.rangeHighPriceMicros,
      values.rangeLowPriceMicros,
      values.lastClosePriceMicros,
    ].map(BigInt)
    if (
      prices.some((price) => price > BigInt(Number.MAX_SAFE_INTEGER)) ||
      BigInt(values.rangeHighPriceMicros) < BigInt(values.rangeLowPriceMicros) ||
      [values.referencePriceMicros, values.lastClosePriceMicros].some(
        (price) =>
          BigInt(price) < BigInt(values.rangeLowPriceMicros) || BigInt(price) > BigInt(values.rangeHighPriceMicros),
      )
    ) {
      return yield* Result.fail(failure('input', 'feature prices violate their numeric domain'))
    }
    return feature
  })

const binary64 = new DataView(new ArrayBuffer(8))
const doubleBits = (value: number): string => {
  binary64.setFloat64(0, value)
  return binary64.getBigUint64(0).toString(16).padStart(16, '0')
}

export const featureBarContentHash = (bar: IntradayBar): Result.Result<string, MarketFeatureFailure> => {
  const fields = [
    bar.provider,
    bar.universeId,
    bar.universeSymbolHash,
    bar.feed,
    bar.marketSession,
    bar.delayClass,
    bar.symbol,
    String(intradayInstantNanos(bar.eventAt)),
    String(intradayInstantNanos(bar.ingestedAt)),
    bar.channel,
    String(bar.final),
    String(bar.schemaVersion),
    doubleBits(bar.open),
    doubleBits(bar.high),
    doubleBits(bar.low),
    doubleBits(bar.close),
    doubleBits(bar.volume),
    bar.vwap === null ? 'null' : doubleBits(bar.vwap),
    bar.tradeCount ?? 'null',
  ]
  if (!fields.every((field) => typeof field === 'string' && field.isWellFormed())) return marketFeatureHash(fields)
  return Result.try({
    try: () => sha256(JSON.stringify(fields)),
    catch: (cause) =>
      failure('hash', 'feature content is not canonical', {
        _tag: 'CanonicalJsonFailure',
        path: '$',
        reason: 'sha256-failed',
        actualType: 'canonical-json',
        operation: 'sha256',
        cause,
      }),
  })
}

export const featureMatchesBars = (
  feature: RollingMarketFeature,
  bars: readonly IntradayBar[],
): Result.Result<boolean, MarketFeatureFailure> =>
  Result.gen(function* () {
    const { material } = feature
    const ordered = bars.toSorted((a, b) => (a.eventAt < b.eventAt ? -1 : a.eventAt > b.eventAt ? 1 : 0))
    if (ordered.length !== material.inputs.length) return false
    for (const [index, bar] of ordered.entries()) {
      const input = material.inputs[index]
      if (
        input === undefined ||
        bar.provider !== material.provider ||
        bar.feed !== material.feed ||
        bar.delayClass !== material.delayClass ||
        bar.universeId !== material.universeId ||
        bar.universeSymbolHash !== material.universeSymbolHash ||
        bar.symbol !== material.symbol ||
        bar.marketSession !== intradayEquityClockSession(bar.eventAt) ||
        !bar.final ||
        input.eventTimeNanos !== String(intradayInstantNanos(bar.eventAt)) ||
        input.ingestionTimeNanos !== String(intradayInstantNanos(bar.ingestedAt)) ||
        input.sourceTopic !== bar.sourceTopic ||
        input.sourcePartition !== bar.sourcePartition ||
        input.sourceOffset !== bar.sourceOffset ||
        input.contentHash !== (yield* featureBarContentHash(bar))
      )
        return false
    }
    return true
  })
