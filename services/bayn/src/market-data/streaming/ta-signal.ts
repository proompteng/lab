import { createHash } from 'node:crypto'
import { Result, Schema } from 'effect'

import taSignalAvroSchemaJson from '../../../../dorvud/technical-analysis/src/main/resources/schemas/ta-signals.avsc' with { type: 'json' }
import { instrumentMarket, MarketKind } from '../../instruments'
import { isStrictNonEmptyString, SymbolSchema } from '../../schemas'
import { newYorkDateFromEpochMillis, utcInstantFromEpochMillis } from '../../time'
import { MarketFeatureFailure, marketFeatureClockSkewAllowanceMs } from '../features/contract'
import { intradayEquityClockSession, intradayInstantNanos } from '../intraday/time'
import { canonicalRawTimestamp } from './raw-events'

export const taSignalsTopic = 'torghut.ta.signals.v1' as const
export const taSignalWireMagicByte = 0 as const
export const taSignalSchemaId = 9 as const
export const taSignalSchemaVersion = 1 as const
export const taSignalSupportedEnvelopeVersion = 2 as const
export const taSignalSupportedSource = 'ta' as const
export const taSignalRecovered1mSource = 'rest' as const
export type TaSignalSource = typeof taSignalSupportedSource | typeof taSignalRecovered1mSource
export const taSignalMaxPayloadBytes = 65_536 as const

export type TaSignalWindowSize = 'PT1S' | 'PT1M'

export type TaSignalSession = 'pre' | 'regular' | 'post'

export interface TaSignalWindow {
  readonly size: TaSignalWindowSize
  readonly step: TaSignalWindowSize
  readonly start: string
  readonly end: string
  readonly startMs: number
  readonly endMs: number
}

export interface TaSignalMacd {
  readonly macd: number
  readonly signal: number
  readonly hist: number
}

export interface TaSignalEma {
  readonly ema12: number
  readonly ema26: number
}

export interface TaSignalBollinger {
  readonly mid: number
  readonly upper: number
  readonly lower: number
}

export interface TaSignalVwap {
  readonly session: number
  readonly w5m: number | null
}

export interface TaSignalImbalance {
  readonly spread: number
  readonly bidPx: number
  readonly askPx: number
  readonly bidSz: number
  readonly askSz: number
}

export interface TaSignalRealizedVol {
  readonly w60s: number
}

export interface TaSignalMicrostructureV1 {
  readonly schemaVersion: string
  readonly symbol: string
  readonly horizon: string
  readonly directionProbabilities: {
    readonly up: number
    readonly flat: number
    readonly down: number
  }
  readonly uncertaintyBand: string
  readonly expectedSpreadImpactBps: number
  readonly expectedSlippageBps: number
  readonly featureQualityStatus: string
  readonly artifact: {
    readonly modelId: string
    readonly featureSchemaVersion: string
    readonly trainingRunId: string
  }
}

export interface TaSignal {
  readonly schemaId: typeof taSignalSchemaId
  readonly schemaVersion: typeof taSignalSchemaVersion
  readonly version: typeof taSignalSupportedEnvelopeVersion
  readonly isFinal: true
  readonly source: TaSignalSource
  readonly symbol: string
  readonly seq: string
  readonly eventTs: string
  readonly ingestTs: string
  readonly eventTsMs: number
  readonly ingestTsMs: number
  readonly session: TaSignalSession
  readonly sessionDate: string
  readonly window: TaSignalWindow
  readonly ema: TaSignalEma | null
  readonly macd: TaSignalMacd | null
  readonly rsi14: number | null
  readonly boll: TaSignalBollinger | null
  readonly vwap: TaSignalVwap | null
  readonly volRealized: TaSignalRealizedVol | null
  readonly imbalance: TaSignalImbalance | null
  readonly microstructureSignalV1: TaSignalMicrostructureV1 | null
}

export interface DecodeTaSignalOptions {
  readonly observedAtMs?: number
  readonly clockSkewAllowanceMs?: number
  readonly allowedSymbols?: readonly string[]
}

export type DecodedTaSignalOutcome =
  | { readonly kind: 'accepted'; readonly signal: TaSignal }
  | { readonly kind: 'ignored'; readonly symbol: string }

export interface KafkaBinaryRecord {
  readonly topic: string
  readonly partition: number
  readonly offset: string
  readonly timestampMs?: number
  readonly value: Buffer | Uint8Array
}

export interface DecodedTaSignalRecord {
  readonly topic: string
  readonly partition: number
  readonly offset: string
  readonly timestampMs?: number
  readonly contentHash: string
  readonly signal: TaSignal
}

const isRecordObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const deepFreeze = <T>(value: T): T => {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item)
    return Object.freeze(value)
  }
  if (isRecordObject(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested)
    return Object.freeze(value)
  }
  return value
}

/**
 * Exact canonical schema imported from `services/dorvud/technical-analysis/src/main/resources/schemas/ta-signals.avsc`
 * (Schema Registry ID 9, version 1). Equality and SHA-256 fingerprint are verified in `ta-signal.test.ts`.
 */
export const taSignalAvroSchema: Readonly<Record<string, unknown>> = deepFreeze(structuredClone(taSignalAvroSchemaJson))

const taSignalSchemaId9FingerprintSha256 = 'a8a02293f3412b42a89a06550042c9bfbd8662738b78c45a9466b89c170f4fd2' as const
const wireHeaderBytes = 5
const maxInt64 = 9_223_372_036_854_775_807n
const maxEpochMs = 253_402_300_799_999
const maxClockSkewAllowanceMs = 60_000
const nanosPerMs = 1_000_000n
const oneSecondNanos = 1_000_000_000n
const oneMinuteNanos = 60_000_000_000n
const maxOffsetText = maxInt64.toString()
export const TaSignalPartitionSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 }))
export const TaSignalOffsetSchema = Schema.String.check(
  Schema.makeFilter(
    (offset: string) =>
      offset.length <= maxOffsetText.length &&
      (offset.length < maxOffsetText.length || offset <= maxOffsetText) &&
      /^(?:0|[1-9][0-9]*)$/.test(offset),
    { expected: 'a canonical nonnegative Kafka offset fitting a signed 64-bit integer' },
  ),
)
export const isTaSignalPartition = Schema.is(TaSignalPartitionSchema)
export const isTaSignalOffset = Schema.is(TaSignalOffsetSchema)
const isEquitySymbol = Schema.is(SymbolSchema)
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const avroPrimitives = new Set(['null', 'boolean', 'int', 'long', 'float', 'double', 'bytes', 'string'])

const fail = (reason: MarketFeatureFailure['reason'], message: string, cause?: unknown): MarketFeatureFailure =>
  new MarketFeatureFailure({ reason, message, ...(cause === undefined ? {} : { cause }) })

const avroParsingCanonicalForm = (node: unknown, enclosingNs: string, known = new Set<string>()): string => {
  if (typeof node === 'string') {
    if (avroPrimitives.has(node)) return JSON.stringify(node)
    const resolved = node.includes('.') || enclosingNs.length === 0 ? node : `${enclosingNs}.${node}`
    if (!known.has(resolved)) throw fail('schema', `Unknown Avro schema type reference ${resolved}`)
    return JSON.stringify(resolved)
  }
  if (Array.isArray(node)) {
    return `[${node.map((branch) => avroParsingCanonicalForm(branch, enclosingNs, known)).join(',')}]`
  }
  if (!isRecordObject(node)) throw fail('schema', 'Invalid Avro schema node')
  const schemaType = node['type']
  if (typeof schemaType === 'string' && avroPrimitives.has(schemaType)) return JSON.stringify(schemaType)
  if (schemaType !== 'record') throw fail('schema', `Unsupported Avro schema type ${String(schemaType)}`)
  const rawName = node['name']
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw fail('schema', 'Avro record schema requires a non-empty string name')
  }
  const dot = rawName.lastIndexOf('.')
  const rawNs = node['namespace']
  const namespace = dot >= 0 ? rawName.slice(0, dot) : typeof rawNs === 'string' ? rawNs : enclosingNs
  const fullname = dot >= 0 ? rawName : namespace.length > 0 ? `${namespace}.${rawName}` : rawName
  if (known.has(fullname)) throw fail('schema', `Duplicate Avro record name ${fullname}`)
  known.add(fullname)
  const rawFields = node['fields']
  if (!Array.isArray(rawFields)) throw fail('schema', `Avro record ${fullname} is missing fields array`)
  const fields = rawFields.map((field) => {
    if (!isRecordObject(field) || typeof field['name'] !== 'string' || field['name'].length === 0) {
      throw fail('schema', `Avro record ${fullname} has an invalid field definition`)
    }
    return `{"name":${JSON.stringify(field['name'])},"type":${avroParsingCanonicalForm(field['type'], namespace, known)}}`
  })
  return `{"name":${JSON.stringify(fullname)},"type":"record","fields":[${fields.join(',')}]}`
}

const taSignalFingerprintResult: Result.Result<string, MarketFeatureFailure> = Result.try({
  try: () => createHash('sha256').update(avroParsingCanonicalForm(taSignalAvroSchema, ''), 'utf8').digest('hex'),
  catch: (cause) =>
    cause instanceof MarketFeatureFailure ? cause : fail('schema', 'Invalid canonical ta-signals Avro schema', cause),
})

export const getTaSignalAvroSchemaFingerprintSha256 = (): string => {
  if (Result.isFailure(taSignalFingerprintResult)) throw taSignalFingerprintResult.failure
  return taSignalFingerprintResult.success
}

class AvroWireReader {
  private readonly view: DataView
  private offset = 0

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  get remaining(): number {
    return this.bytes.byteLength - this.offset
  }

  private readZigZag(maxBytes: number, lastByteMask: number, label: 'int' | 'long'): bigint {
    let result = 0n
    let shift = 0n
    for (let i = 0; i < maxBytes; i += 1) {
      const byte = this.bytes[this.offset]
      if (byte === undefined) throw fail('schema', `Truncated Avro ${label} varint`)
      this.offset += 1
      if (i === maxBytes - 1 && (byte & ~lastByteMask) !== 0) {
        throw fail('schema', `Avro ${label} varint overflows ${maxBytes === 5 ? 32 : 64}-bit signed integer`)
      }
      result |= BigInt(byte & 0x7f) << shift
      if ((byte & 0x80) === 0) return (result >> 1n) ^ -(result & 1n)
      shift += 7n
    }
    throw fail('schema', `Avro ${label} varint exceeds maximum byte length`)
  }

  int(): number {
    return Number(this.readZigZag(5, 0x0f, 'int'))
  }

  long(): bigint {
    return this.readZigZag(10, 0x01, 'long')
  }

  boolean(): boolean {
    const byte = this.bytes[this.offset]
    if (byte === undefined) throw fail('schema', 'Truncated Avro boolean')
    this.offset += 1
    if (byte !== 0 && byte !== 1) throw fail('schema', `Invalid Avro boolean byte ${byte}`)
    return byte === 1
  }

  double(): number {
    if (this.offset + 8 > this.bytes.byteLength) throw fail('schema', 'Truncated Avro double')
    const value = this.view.getFloat64(this.offset, true)
    this.offset += 8
    return value === 0 ? 0 : value
  }

  string(): string {
    const lengthBig = this.long()
    if (lengthBig < 0n || lengthBig > BigInt(this.remaining)) {
      throw fail('schema', 'Avro string length is negative or exceeds remaining payload bytes')
    }
    const length = Number(lengthBig)
    const slice = this.bytes.subarray(this.offset, this.offset + length)
    this.offset += length
    const decoded = Result.try({
      try: () => utf8Decoder.decode(slice),
      catch: (cause) => fail('schema', 'Avro string contains invalid UTF-8 bytes', cause),
    })
    if (Result.isFailure(decoded)) throw decoded.failure
    return decoded.success
  }

  nullable<T>(read: () => T): T | null {
    const branch = this.long()
    if (branch === 0n) return null
    if (branch === 1n) return read()
    throw fail('schema', 'Avro union branch index is out of range')
  }

  intOrNull(): number | null {
    const branch = this.long()
    if (branch === 0n) return this.int()
    if (branch === 1n) return null
    throw fail('schema', 'Avro union branch index is out of range')
  }
}

interface WireTaSignal {
  readonly ingestTs: string
  readonly eventTs: string
  readonly symbol: string
  readonly seq: bigint
  readonly isFinal: boolean | null
  readonly source: string | null
  readonly window: {
    readonly size: string
    readonly step: string | null
    readonly start: string | null
    readonly end: string | null
  } | null
  readonly macd: TaSignalMacd | null
  readonly ema: TaSignalEma | null
  readonly rsi14: number | null
  readonly boll: TaSignalBollinger | null
  readonly vwap: TaSignalVwap | null
  readonly imbalance: TaSignalImbalance | null
  readonly volRealized: TaSignalRealizedVol | null
  readonly microstructureSignalV1: TaSignalMicrostructureV1 | null
  readonly version: number | null
}

/** Reads the exact 16-field `torghut.ta.TaSignal` record (Schema Registry ID 9, v1) in wire order. */
const readWireTaSignal = (body: Uint8Array): Result.Result<WireTaSignal, MarketFeatureFailure> =>
  Result.try({
    try: () => {
      const r = new AvroWireReader(body)
      const ingestTs = r.string()
      const eventTs = r.string()
      const symbol = r.string()
      const seq = r.long()
      const isFinal = r.nullable(() => r.boolean())
      const source = r.nullable(() => r.string())
      const window = r.nullable(() => ({
        size: r.string(),
        step: r.nullable(() => r.string()),
        start: r.nullable(() => r.string()),
        end: r.nullable(() => r.string()),
      }))
      const macd = r.nullable(() => ({ macd: r.double(), signal: r.double(), hist: r.double() }))
      const ema = r.nullable(() => ({ ema12: r.double(), ema26: r.double() }))
      const rsi14 = r.nullable(() => r.double())
      const boll = r.nullable(() => ({ mid: r.double(), upper: r.double(), lower: r.double() }))
      const vwap = r.nullable(() => ({ session: r.double(), w5m: r.nullable(() => r.double()) }))
      const imbalance = r.nullable(() => ({
        spread: r.double(),
        bidPx: r.double(),
        askPx: r.double(),
        bidSz: r.double(),
        askSz: r.double(),
      }))
      const volRealized = r.nullable(() => ({ w60s: r.double() }))
      const microstructureSignalV1 = r.nullable(() => ({
        schemaVersion: r.string(),
        symbol: r.string(),
        horizon: r.string(),
        directionProbabilities: { up: r.double(), flat: r.double(), down: r.double() },
        uncertaintyBand: r.string(),
        expectedSpreadImpactBps: r.double(),
        expectedSlippageBps: r.double(),
        featureQualityStatus: r.string(),
        artifact: {
          modelId: r.string(),
          featureSchemaVersion: r.string(),
          trainingRunId: r.string(),
        },
      }))
      const version = r.intOrNull()
      if (r.remaining !== 0) {
        throw fail('schema', 'ta-signals Avro payload is truncated or has trailing bytes')
      }
      return {
        ingestTs,
        eventTs,
        symbol,
        seq,
        isFinal,
        source,
        window,
        macd,
        ema,
        rsi14,
        boll,
        vwap,
        imbalance,
        volRealized,
        microstructureSignalV1,
        version,
      }
    },
    catch: (cause) =>
      cause instanceof MarketFeatureFailure ? cause : fail('schema', 'Failed to decode ta-signals Avro payload', cause),
  })

const isFiniteNumber = (value: number): boolean => Number.isFinite(value)

interface ParsedInstant {
  readonly canonical: string
  readonly nanos: bigint
  readonly millis: number
}

const parseInstant = (value: string, label: string): Result.Result<ParsedInstant, MarketFeatureFailure> =>
  Result.gen(function* () {
    const canonical = yield* canonicalRawTimestamp(value).pipe(
      Result.mapError((cause) => fail('schema', `Invalid ${label} timestamp`, cause)),
    )
    const nanos = intradayInstantNanos(canonical)
    const millisBig = nanos / nanosPerMs
    if (millisBig < 0n || millisBig > BigInt(maxEpochMs)) {
      return yield* Result.fail(fail('schema', `${label} timestamp is outside the representable UTC range`))
    }
    return { canonical, nanos, millis: Number(millisBig) }
  })

const validateTimingOptions = (
  options?: DecodeTaSignalOptions,
): Result.Result<
  { readonly observedAtMs: number | undefined; readonly clockSkewAllowanceMs: number },
  MarketFeatureFailure
> => {
  const observedAtMs = options?.observedAtMs
  if (
    observedAtMs !== undefined &&
    (!Number.isSafeInteger(observedAtMs) || observedAtMs < 0 || observedAtMs > maxEpochMs)
  ) {
    return Result.fail(fail('window', 'observedAtMs must be a safe epoch millisecond integer'))
  }
  const clockSkewAllowanceMs = options?.clockSkewAllowanceMs ?? marketFeatureClockSkewAllowanceMs
  if (
    !Number.isSafeInteger(clockSkewAllowanceMs) ||
    clockSkewAllowanceMs < 0 ||
    clockSkewAllowanceMs > maxClockSkewAllowanceMs
  ) {
    return Result.fail(fail('window', 'clockSkewAllowanceMs must be a bounded non-negative safe integer'))
  }
  return Result.succeed({ observedAtMs, clockSkewAllowanceMs })
}

const validateIndicators = (wire: WireTaSignal): Result.Result<void, MarketFeatureFailure> => {
  const { ema, macd, rsi14, boll, vwap, volRealized, imbalance, microstructureSignalV1: micro } = wire
  if (ema !== null && (!isFiniteNumber(ema.ema12) || !isFiniteNumber(ema.ema26) || ema.ema12 <= 0 || ema.ema26 <= 0)) {
    return Result.fail(fail('input', 'ema values must be positive finite numbers'))
  }
  if (macd !== null) {
    if (!isFiniteNumber(macd.macd) || !isFiniteNumber(macd.signal) || !isFiniteNumber(macd.hist)) {
      return Result.fail(fail('input', 'macd values must be finite numbers'))
    }
    const tolerance = 1e-9 * Math.max(1, Math.abs(macd.macd), Math.abs(macd.signal), Math.abs(macd.hist))
    if (Math.abs(macd.macd - macd.signal - macd.hist) > tolerance) {
      return Result.fail(fail('input', 'macd.hist does not match macd - signal'))
    }
  }
  if (rsi14 !== null && (!isFiniteNumber(rsi14) || rsi14 < 0 || rsi14 > 100)) {
    return Result.fail(fail('input', 'rsi14 must be a finite number in [0, 100]'))
  }
  if (boll !== null) {
    if (!isFiniteNumber(boll.mid) || !isFiniteNumber(boll.upper) || !isFiniteNumber(boll.lower)) {
      return Result.fail(fail('input', 'bollinger values must be finite numbers'))
    }
    if (boll.mid <= 0 || boll.upper < boll.mid || boll.mid < boll.lower) {
      return Result.fail(fail('input', 'bollinger bands must satisfy mid > 0 and lower <= mid <= upper'))
    }
  }
  if (vwap !== null) {
    if (!isFiniteNumber(vwap.session) || vwap.session <= 0) {
      return Result.fail(fail('input', 'vwap.session must be a positive finite number'))
    }
    if (vwap.w5m !== null && (!isFiniteNumber(vwap.w5m) || vwap.w5m <= 0)) {
      return Result.fail(fail('input', 'vwap.w5m must be null or a positive finite number'))
    }
  }
  if (volRealized !== null && (!isFiniteNumber(volRealized.w60s) || volRealized.w60s < 0)) {
    return Result.fail(fail('input', 'vol_realized.w60s must be a non-negative finite number'))
  }
  if (imbalance !== null) {
    if (
      !isFiniteNumber(imbalance.spread) ||
      !isFiniteNumber(imbalance.bidPx) ||
      !isFiniteNumber(imbalance.askPx) ||
      !isFiniteNumber(imbalance.bidSz) ||
      !isFiniteNumber(imbalance.askSz)
    ) {
      return Result.fail(fail('input', 'imbalance values must be finite numbers'))
    }
    if (imbalance.bidPx < 0 || imbalance.askPx < 0 || imbalance.bidSz < 0 || imbalance.askSz < 0) {
      return Result.fail(fail('input', 'imbalance prices and sizes must be non-negative'))
    }
    if ((imbalance.bidPx === 0 && imbalance.bidSz > 0) || (imbalance.askPx === 0 && imbalance.askSz > 0)) {
      return Result.fail(fail('input', 'imbalance cannot report positive size at a zero price'))
    }
    if (imbalance.bidPx > 0 && imbalance.askPx > 0 && (imbalance.askPx < imbalance.bidPx || imbalance.spread < 0)) {
      return Result.fail(fail('input', 'imbalance quote is crossed'))
    }
    const tolerance = 1e-9 * Math.max(1, Math.abs(imbalance.askPx), Math.abs(imbalance.bidPx))
    if (Math.abs(imbalance.spread - (imbalance.askPx - imbalance.bidPx)) > tolerance) {
      return Result.fail(fail('input', 'imbalance.spread does not match ask_px - bid_px'))
    }
  }
  if (micro !== null) {
    if (
      !isStrictNonEmptyString(micro.schemaVersion) ||
      !isStrictNonEmptyString(micro.symbol) ||
      !isStrictNonEmptyString(micro.horizon) ||
      !isStrictNonEmptyString(micro.uncertaintyBand) ||
      !isStrictNonEmptyString(micro.featureQualityStatus) ||
      !isStrictNonEmptyString(micro.artifact.modelId) ||
      !isStrictNonEmptyString(micro.artifact.featureSchemaVersion) ||
      !isStrictNonEmptyString(micro.artifact.trainingRunId)
    ) {
      return Result.fail(fail('input', 'microstructure_signal_v1 metadata fields must be strict non-empty strings'))
    }
    if (micro.symbol !== wire.symbol) {
      return Result.fail(fail('input', 'microstructure_signal_v1 symbol differs from envelope symbol'))
    }
    const { up, flat, down } = micro.directionProbabilities
    if (
      !isFiniteNumber(up) ||
      !isFiniteNumber(flat) ||
      !isFiniteNumber(down) ||
      up < 0 ||
      up > 1 ||
      flat < 0 ||
      flat > 1 ||
      down < 0 ||
      down > 1 ||
      Math.abs(up + flat + down - 1) > 1e-6
    ) {
      return Result.fail(fail('input', 'microstructure_signal_v1 direction probabilities must be valid and sum to 1'))
    }
    if (!isFiniteNumber(micro.expectedSpreadImpactBps) || !isFiniteNumber(micro.expectedSlippageBps)) {
      return Result.fail(fail('input', 'microstructure_signal_v1 bps estimates must be finite numbers'))
    }
  }
  return Result.void
}

const decodeTaSignalWireFrame = (
  bytes: Buffer | Uint8Array,
  options?: DecodeTaSignalOptions,
): Result.Result<
  {
    readonly timing: { readonly observedAtMs: number | undefined; readonly clockSkewAllowanceMs: number }
    readonly wire: WireTaSignal
  },
  MarketFeatureFailure
> =>
  Result.gen(function* () {
    const timing = yield* validateTimingOptions(options)
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength <= wireHeaderBytes ||
      bytes.byteLength > taSignalMaxPayloadBytes
    ) {
      return yield* Result.fail(fail('schema', 'ta-signals payload must be a bounded framed Avro byte array'))
    }
    const headerView = new DataView(bytes.buffer, bytes.byteOffset, wireHeaderBytes)
    if (headerView.getUint8(0) !== taSignalWireMagicByte) {
      return yield* Result.fail(fail('schema', 'ta-signals frame must start with Confluent magic byte 0'))
    }
    const schemaId = headerView.getUint32(1, false)
    if (schemaId !== taSignalSchemaId) {
      return yield* Result.fail(fail('schema', `Unsupported ta-signals schema ID ${schemaId}; expected 9`))
    }
    const fingerprint = yield* taSignalFingerprintResult
    if (fingerprint !== taSignalSchemaId9FingerprintSha256) {
      return yield* Result.fail(
        fail('schema', `ta-signals schema fingerprint mismatch: expected ${taSignalSchemaId9FingerprintSha256}`),
      )
    }

    const wire = yield* readWireTaSignal(bytes.subarray(wireHeaderBytes))
    return { timing, wire }
  })

const validateWireTaSignal = (
  wire: WireTaSignal,
  timing: { readonly observedAtMs: number | undefined; readonly clockSkewAllowanceMs: number },
  options?: DecodeTaSignalOptions,
): Result.Result<TaSignal, MarketFeatureFailure> =>
  Result.gen(function* () {
    if (wire.version !== taSignalSupportedEnvelopeVersion) {
      return yield* Result.fail(fail('identity', 'Unsupported ta-signals envelope version; expected 2'))
    }
    if (wire.isFinal !== true) {
      return yield* Result.fail(fail('identity', 'ta-signals record must be final (is_final === true)'))
    }
    const source: TaSignalSource | undefined =
      wire.source === taSignalSupportedSource
        ? taSignalSupportedSource
        : wire.source === taSignalRecovered1mSource && wire.window?.size === 'PT1M'
          ? taSignalRecovered1mSource
          : undefined
    if (source === undefined) {
      return yield* Result.fail(fail('identity', 'Unsupported ta-signals source; expected "ta" or PT1M "rest"'))
    }
    if (!isEquitySymbol(wire.symbol) || instrumentMarket(wire.symbol) !== MarketKind.Equity) {
      return yield* Result.fail(fail('identity', 'ta-signals symbol must be a valid US equity symbol'))
    }
    if (options?.allowedSymbols !== undefined && !options.allowedSymbols.includes(wire.symbol)) {
      return yield* Result.fail(fail('identity', `ta-signals symbol ${wire.symbol} is outside allowedSymbols`))
    }
    if (wire.seq < 0n || wire.seq > maxInt64) {
      return yield* Result.fail(fail('input', 'ta-signals seq must be a non-negative signed 64-bit integer'))
    }

    if (wire.window === null) {
      return yield* Result.fail(fail('window', 'ta-signals window must be present'))
    }
    const windowSize: TaSignalWindowSize | undefined =
      wire.window.size === 'PT1S' ? 'PT1S' : wire.window.size === 'PT1M' ? 'PT1M' : undefined
    if (windowSize === undefined) {
      return yield* Result.fail(fail('window', 'Unsupported ta-signals window size; expected PT1S or PT1M'))
    }
    if (wire.window.step !== windowSize) {
      return yield* Result.fail(fail('window', 'ta-signals window step must equal window size'))
    }
    if (wire.window.start === null || wire.window.end === null) {
      return yield* Result.fail(fail('window', 'ta-signals window start and end must be present'))
    }

    const windowStart = yield* parseInstant(wire.window.start, 'window.start')
    const windowEnd = yield* parseInstant(wire.window.end, 'window.end')
    const event = yield* parseInstant(wire.eventTs, 'event_ts')
    const ingested = yield* parseInstant(wire.ingestTs, 'ingest_ts')

    const expectedDurationNanos = windowSize === 'PT1S' ? oneSecondNanos : oneMinuteNanos
    if (
      windowEnd.nanos - windowStart.nanos !== expectedDurationNanos ||
      windowStart.nanos % expectedDurationNanos !== 0n
    ) {
      return yield* Result.fail(fail('window', `ta-signals ${windowSize} window must be aligned and exact`))
    }
    const expectedEventNanos = windowSize === 'PT1S' ? windowEnd.nanos : windowStart.nanos
    if (event.nanos !== expectedEventNanos) {
      return yield* Result.fail(
        fail(
          'window',
          windowSize === 'PT1S'
            ? 'ta-signals PT1S eventTs must equal window.end'
            : 'ta-signals PT1M eventTs must equal window.start',
        ),
      )
    }

    const startSession = intradayEquityClockSession(windowStart.canonical)
    const endSession = intradayEquityClockSession(utcInstantFromEpochMillis(windowEnd.millis - 1))
    const sessionDate = newYorkDateFromEpochMillis(windowStart.millis)
    const endSessionDate = newYorkDateFromEpochMillis(windowEnd.millis - 1)
    if (startSession === null || endSession !== startSession || endSessionDate !== sessionDate) {
      return yield* Result.fail(fail('window', 'ta-signals window must fall within a single IEX trading session'))
    }

    const skewNanos = BigInt(timing.clockSkewAllowanceMs) * nanosPerMs
    if (ingested.nanos + skewNanos < windowEnd.nanos) {
      return yield* Result.fail(fail('window', 'ta-signals ingestTs precedes window close beyond clock skew'))
    }
    if (timing.observedAtMs !== undefined) {
      const observedLimitNanos = BigInt(timing.observedAtMs + timing.clockSkewAllowanceMs) * nanosPerMs + 999_999n
      if (
        windowEnd.nanos > observedLimitNanos ||
        event.nanos > observedLimitNanos ||
        ingested.nanos > observedLimitNanos
      ) {
        return yield* Result.fail(fail('window', 'ta-signals timestamp is in the future relative to observedAtMs'))
      }
    }

    yield* validateIndicators(wire)

    return {
      schemaId: taSignalSchemaId,
      schemaVersion: taSignalSchemaVersion,
      version: taSignalSupportedEnvelopeVersion,
      isFinal: true,
      source,
      symbol: wire.symbol,
      seq: wire.seq.toString(),
      eventTs: event.canonical,
      ingestTs: ingested.canonical,
      eventTsMs: event.millis,
      ingestTsMs: ingested.millis,
      session: startSession,
      sessionDate,
      window: {
        size: windowSize,
        step: windowSize,
        start: windowStart.canonical,
        end: windowEnd.canonical,
        startMs: windowStart.millis,
        endMs: windowEnd.millis,
      },
      ema: wire.ema,
      macd: wire.macd,
      rsi14: wire.rsi14,
      boll: wire.boll,
      vwap: wire.vwap,
      volRealized: wire.volRealized,
      imbalance: wire.imbalance,
      microstructureSignalV1: wire.microstructureSignalV1,
    }
  })

export const decodeTaSignal = (
  bytes: Buffer | Uint8Array,
  options?: DecodeTaSignalOptions,
): Result.Result<TaSignal, MarketFeatureFailure> =>
  Result.gen(function* () {
    const { timing, wire } = yield* decodeTaSignalWireFrame(bytes, options)
    return yield* validateWireTaSignal(wire, timing, options)
  })

/**
 * Synchronous universe-scoped decoder for shared TA signal topics: validates wire framing and Avro
 * schema strictly, ignores non-Bayn symbols outside `allowedSymbols` before envelope identity checks,
 * and validates every Bayn-universe record with the full `decodeTaSignal` contract.
 */
export const decodeTaSignalForUniverse = (
  bytes: Buffer | Uint8Array,
  options: DecodeTaSignalOptions & { readonly allowedSymbols: readonly string[] },
): Result.Result<DecodedTaSignalOutcome, MarketFeatureFailure> =>
  Result.gen(function* () {
    const { timing, wire } = yield* decodeTaSignalWireFrame(bytes, options)
    if (isStrictNonEmptyString(wire.symbol) && !options.allowedSymbols.includes(wire.symbol)) {
      return { kind: 'ignored' as const, symbol: wire.symbol }
    }
    const signal = yield* validateWireTaSignal(wire, timing, options)
    return { kind: 'accepted' as const, signal }
  })

export const decodeTaSignalKafkaRecord = (
  record: KafkaBinaryRecord,
  options?: DecodeTaSignalOptions,
): Result.Result<DecodedTaSignalRecord, MarketFeatureFailure> =>
  Result.gen(function* () {
    const timing = yield* validateTimingOptions(options)
    if (record.topic !== taSignalsTopic) {
      return yield* Result.fail(fail('input', `Unexpected ta-signals topic ${record.topic}`))
    }
    if (!isTaSignalPartition(record.partition)) {
      return yield* Result.fail(fail('input', 'ta-signals Kafka partition is outside the valid domain'))
    }
    if (!isTaSignalOffset(record.offset)) {
      return yield* Result.fail(fail('input', 'ta-signals Kafka offset is invalid or exceeds int64'))
    }
    // Flink SignalSerializationSchema writes event time (window.start for PT1M, window.end for PT1S) to ProducerRecord.timestamp.
    if (
      record.timestampMs !== undefined &&
      (!Number.isSafeInteger(record.timestampMs) ||
        record.timestampMs < 0 ||
        record.timestampMs > maxEpochMs ||
        (timing.observedAtMs !== undefined && record.timestampMs > timing.observedAtMs + timing.clockSkewAllowanceMs))
    ) {
      return yield* Result.fail(fail('input', 'ta-signals Kafka timestampMs is invalid or in the future'))
    }
    const signal = yield* decodeTaSignal(record.value, options)
    const contentHash = createHash('sha256').update(record.value).digest('hex')
    return {
      topic: record.topic,
      partition: record.partition,
      offset: record.offset,
      ...(record.timestampMs === undefined ? {} : { timestampMs: record.timestampMs }),
      contentHash,
      signal,
    }
  })
