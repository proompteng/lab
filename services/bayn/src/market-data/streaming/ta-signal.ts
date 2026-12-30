import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Data, Result, Schema } from 'effect'

import { instrumentMarket, MarketKind } from '../../instruments'
import { isStrictNonEmptyString, SymbolSchema } from '../../schemas'
import { newYorkDateFromEpochMillis, utcInstantFromEpochMillis } from '../../time'
import { marketFeatureClockSkewAllowanceMs } from '../features/contract'
import { intradayEquityClockSession, intradayInstantNanos } from '../intraday/time'
import { canonicalRawTimestamp } from './raw-events'

export const taSignalsTopic = 'torghut.ta.signals.v1' as const
export const taSignalWireMagicByte = 0 as const
export const taSignalSchemaId = 9 as const
export const taSignalSchemaVersion = 1 as const
export const taSignalSupportedEnvelopeVersion = 2 as const
export const taSignalSupportedSource = 'ta' as const

export enum TaSignalWindowSize {
  PT1S = 'PT1S',
  PT1M = 'PT1M',
}

export type TaSignalSession = 'pre' | 'regular' | 'post'

export type TaSignalDecodeErrorCode =
  | 'framing'
  | 'avro'
  | 'version'
  | 'finality'
  | 'source'
  | 'symbol'
  | 'seq'
  | 'window'
  | 'timestamp'
  | 'causality'
  | 'numeric'
  | 'transport'

export class TaSignalDecodeError extends Data.TaggedError('TaSignalDecodeError')<{
  readonly code: TaSignalDecodeErrorCode
  readonly message: string
  readonly cause?: unknown
}> {}

export interface DecodedTaSignalWindow {
  readonly size: TaSignalWindowSize
  readonly step: TaSignalWindowSize
  readonly startAt: string
  readonly startAtMs: number
  readonly endAt: string
  readonly endAtMs: number
}

export interface DecodedTaSignalMacd {
  readonly macd: number
  readonly signal: number
  readonly hist: number
}

export interface DecodedTaSignalEma {
  readonly ema12: number
  readonly ema26: number
}

export interface DecodedTaSignalBollinger {
  readonly mid: number
  readonly upper: number
  readonly lower: number
}

export interface DecodedTaSignalVwap {
  readonly session: number
  readonly w5m: number | null
}

export interface DecodedTaSignalImbalance {
  readonly spread: number
  readonly bidPx: number
  readonly askPx: number
  readonly bidSz: number
  readonly askSz: number
}

export interface DecodedTaSignalRealizedVol {
  readonly w60s: number
}

export interface DecodedTaSignalMicrostructureV1 {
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

export interface DecodedTaSignal {
  readonly schemaId: typeof taSignalSchemaId
  readonly schemaVersion: typeof taSignalSchemaVersion
  readonly envelopeVersion: typeof taSignalSupportedEnvelopeVersion
  readonly source: typeof taSignalSupportedSource
  readonly isFinal: true
  readonly symbol: string
  readonly seq: string
  readonly eventAt: string
  readonly eventAtMs: number
  readonly ingestedAt: string
  readonly ingestedAtMs: number
  readonly session: TaSignalSession
  readonly sessionDate: string
  readonly window: DecodedTaSignalWindow
  readonly macd: DecodedTaSignalMacd | null
  readonly ema: DecodedTaSignalEma | null
  readonly rsi14: number | null
  readonly boll: DecodedTaSignalBollinger | null
  readonly vwap: DecodedTaSignalVwap | null
  readonly imbalance: DecodedTaSignalImbalance | null
  readonly volRealized: DecodedTaSignalRealizedVol | null
  readonly microstructureSignalV1: DecodedTaSignalMicrostructureV1 | null
}

export interface DecodeTaSignalOptions {
  readonly observedAtMs: number
  readonly clockSkewAllowanceMs?: number
  readonly allowedSymbols?: readonly string[]
}

export interface KafkaBinaryRecord {
  readonly topic: string
  readonly partition: number
  readonly offset: string
  readonly timestampMs?: number
  readonly value: Uint8Array
}

export interface DecodedTaSignalRecord {
  readonly topic: string
  readonly partition: number
  readonly offset: string
  readonly timestampMs?: number
  readonly contentHash: string
  readonly signal: DecodedTaSignal
}

/**
 * Exact canonical schema matching `services/dorvud/technical-analysis/src/main/resources/schemas/ta-signals.avsc`
 * (Schema Registry ID 9, version 1). Equality and SHA-256 fingerprint are verified in `ta-signal.test.ts`.
 */
export const taSignalAvroSchema = Object.freeze({
  type: 'record',
  name: 'TaSignal',
  namespace: 'torghut.ta',
  fields: [
    { name: 'ingest_ts', type: 'string' },
    { name: 'event_ts', type: 'string' },
    { name: 'symbol', type: 'string' },
    { name: 'seq', type: 'long' },
    { name: 'is_final', type: ['null', 'boolean'], default: null },
    { name: 'source', type: ['null', 'string'], default: null },
    {
      name: 'window',
      type: [
        'null',
        {
          type: 'record',
          name: 'WindowSignal',
          fields: [
            { name: 'size', type: 'string' },
            { name: 'step', type: ['null', 'string'], default: null },
            { name: 'start', type: ['null', 'string'], default: null },
            { name: 'end', type: ['null', 'string'], default: null },
          ],
        },
      ],
      default: null,
    },
    {
      name: 'macd',
      type: [
        'null',
        {
          type: 'record',
          name: 'Macd',
          fields: [
            { name: 'macd', type: 'double' },
            { name: 'signal', type: 'double' },
            { name: 'hist', type: 'double' },
          ],
        },
      ],
      default: null,
    },
    {
      name: 'ema',
      type: [
        'null',
        {
          type: 'record',
          name: 'Ema',
          fields: [
            { name: 'ema12', type: 'double' },
            { name: 'ema26', type: 'double' },
          ],
        },
      ],
      default: null,
    },
    { name: 'rsi14', type: ['null', 'double'], default: null },
    {
      name: 'boll',
      type: [
        'null',
        {
          type: 'record',
          name: 'Bollinger',
          fields: [
            { name: 'mid', type: 'double' },
            { name: 'upper', type: 'double' },
            { name: 'lower', type: 'double' },
          ],
        },
      ],
      default: null,
    },
    {
      name: 'vwap',
      type: [
        'null',
        {
          type: 'record',
          name: 'Vwap',
          fields: [
            { name: 'session', type: 'double' },
            { name: 'w5m', type: ['null', 'double'], default: null },
          ],
        },
      ],
      default: null,
    },
    {
      name: 'imbalance',
      type: [
        'null',
        {
          type: 'record',
          name: 'Imbalance',
          fields: [
            { name: 'spread', type: 'double' },
            { name: 'bid_px', type: 'double' },
            { name: 'ask_px', type: 'double' },
            { name: 'bid_sz', type: 'double' },
            { name: 'ask_sz', type: 'double' },
          ],
        },
      ],
      default: null,
    },
    {
      name: 'vol_realized',
      type: [
        'null',
        {
          type: 'record',
          name: 'RealizedVol',
          fields: [{ name: 'w60s', type: 'double' }],
        },
      ],
      default: null,
    },
    {
      name: 'microstructure_signal_v1',
      type: [
        'null',
        {
          type: 'record',
          name: 'MicrostructureSignalV1',
          fields: [
            { name: 'schema_version', type: 'string' },
            { name: 'symbol', type: 'string' },
            { name: 'horizon', type: 'string' },
            {
              name: 'direction_probabilities',
              type: {
                type: 'record',
                name: 'DirectionProbabilities',
                fields: [
                  { name: 'up', type: 'double' },
                  { name: 'flat', type: 'double' },
                  { name: 'down', type: 'double' },
                ],
              },
            },
            { name: 'uncertainty_band', type: 'string' },
            { name: 'expected_spread_impact_bps', type: 'double' },
            { name: 'expected_slippage_bps', type: 'double' },
            { name: 'feature_quality_status', type: 'string' },
            {
              name: 'artifact',
              type: {
                type: 'record',
                name: 'MicrostructureSignalArtifact',
                fields: [
                  { name: 'model_id', type: 'string' },
                  { name: 'feature_schema_version', type: 'string' },
                  { name: 'training_run_id', type: 'string' },
                ],
              },
            },
          ],
        },
      ],
      default: null,
    },
    { name: 'version', type: ['int', 'null'], default: 1 },
  ],
})

interface RawWindowRecord {
  readonly size: string
  readonly step: string | null
  readonly start: string | null
  readonly end: string | null
}

interface RawMacdRecord {
  readonly macd: number
  readonly signal: number
  readonly hist: number
}

interface RawEmaRecord {
  readonly ema12: number
  readonly ema26: number
}

interface RawBollingerRecord {
  readonly mid: number
  readonly upper: number
  readonly lower: number
}

interface RawVwapRecord {
  readonly session: number
  readonly w5m: number | null
}

interface RawImbalanceRecord {
  readonly spread: number
  readonly bid_px: number
  readonly ask_px: number
  readonly bid_sz: number
  readonly ask_sz: number
}

interface RawRealizedVolRecord {
  readonly w60s: number
}

interface RawMicrostructureRecord {
  readonly schema_version: string
  readonly symbol: string
  readonly horizon: string
  readonly direction_probabilities: {
    readonly up: number
    readonly flat: number
    readonly down: number
  }
  readonly uncertainty_band: string
  readonly expected_spread_impact_bps: number
  readonly expected_slippage_bps: number
  readonly feature_quality_status: string
  readonly artifact: {
    readonly model_id: string
    readonly feature_schema_version: string
    readonly training_run_id: string
  }
}

interface RawTaSignalRecord {
  readonly ingest_ts: string
  readonly event_ts: string
  readonly symbol: string
  readonly seq: bigint
  readonly is_final: boolean | null
  readonly source: string | null
  readonly window: RawWindowRecord | null
  readonly macd: RawMacdRecord | null
  readonly ema: RawEmaRecord | null
  readonly rsi14: number | null
  readonly boll: RawBollingerRecord | null
  readonly vwap: RawVwapRecord | null
  readonly imbalance: RawImbalanceRecord | null
  readonly vol_realized: RawRealizedVolRecord | null
  readonly microstructure_signal_v1: RawMicrostructureRecord | null
  readonly version: number | null
}

interface AvscDecodedResult<A> {
  readonly value: A
  readonly offset: number
}

interface AvscType<A> {
  decode(buffer: Buffer, offset: number): AvscDecodedResult<A>
  fingerprint(algorithm: string): Buffer
}

interface AvscModule {
  readonly Type: {
    forSchema<A>(
      schema: unknown,
      options: {
        readonly wrapUnions: boolean
        readonly registry: Readonly<Record<string, unknown>>
      },
    ): AvscType<A>
  }
  readonly types: {
    readonly LongType: {
      __with(spec: {
        fromBuffer(buf: Buffer): bigint
        toBuffer(value: bigint): Buffer
        fromJSON(value: string | number): bigint
        toJSON(value: bigint): string
        isValid(value: unknown): boolean
        compare(left: bigint, right: bigint): number
      }): unknown
    }
  }
}

const wireHeaderBytes = 5
const maxKafkaPartition = 2_147_483_647
const maxInt64 = 9_223_372_036_854_775_807n
const maxEpochMs = 253_402_300_799_999
const maxClockSkewAllowanceMs = 60_000
const nanosPerMs = 1_000_000n
const oneSecondNanos = 1_000_000_000n
const oneMinuteNanos = 60_000_000_000n
const canonicalOffsetPattern = /^(?:0|[1-9][0-9]*)$/
const isEquitySymbol = Schema.is(SymbolSchema)

const fail = (code: TaSignalDecodeErrorCode, message: string, cause?: unknown): TaSignalDecodeError =>
  new TaSignalDecodeError({ code, message, ...(cause === undefined ? {} : { cause }) })

let cachedType: AvscType<RawTaSignalRecord> | undefined

const getAvroType = (): Result.Result<AvscType<RawTaSignalRecord>, TaSignalDecodeError> => {
  if (cachedType !== undefined) return Result.succeed(cachedType)
  return Result.try({
    try: () => {
      const localRequire = createRequire(import.meta.url)
      const kafkaEntry = realpathSync(localRequire.resolve('@platformatic/kafka'))
      const kafkaRequire = createRequire(kafkaEntry)
      const avsc = kafkaRequire('avsc') as AvscModule
      const bigIntLongType = avsc.types.LongType.__with({
        fromBuffer: (buf) => buf.readBigInt64LE(0),
        toBuffer: (value) => {
          const buf = Buffer.allocUnsafe(8)
          buf.writeBigInt64LE(value, 0)
          return buf
        },
        fromJSON: (value) => BigInt(value),
        toJSON: (value) => value.toString(),
        isValid: (value) => typeof value === 'bigint',
        compare: (left, right) => (left < right ? -1 : left > right ? 1 : 0),
      })
      const compiled = avsc.Type.forSchema<RawTaSignalRecord>(taSignalAvroSchema, {
        wrapUnions: false,
        registry: { long: bigIntLongType },
      })
      cachedType = compiled
      return compiled
    },
    catch: (cause) => fail('avro', 'Failed to initialize pinned avsc runtime for ta-signals schema', cause),
  })
}

export const getTaSignalAvroSchemaFingerprintSha256 = (): string => {
  const compiled = getAvroType()
  if (Result.isFailure(compiled)) throw compiled.failure
  return compiled.success.fingerprint('SHA-256').toString('hex')
}

const normalizeZero = (value: number): number => (value === 0 ? 0 : value)

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

interface ParsedInstant {
  readonly canonical: string
  readonly nanos: bigint
  readonly millis: number
}

const parseInstant = (value: string, label: string): Result.Result<ParsedInstant, TaSignalDecodeError> =>
  Result.gen(function* () {
    const canonical = yield* canonicalRawTimestamp(value).pipe(
      Result.mapError((cause) => fail('timestamp', `Invalid ${label} timestamp`, cause)),
    )
    const nanos = intradayInstantNanos(canonical)
    const millisBig = nanos / nanosPerMs
    if (millisBig < 0n || millisBig > BigInt(maxEpochMs)) {
      return yield* Result.fail(fail('timestamp', `${label} timestamp is outside the representable UTC range`))
    }
    return { canonical, nanos, millis: Number(millisBig) }
  })

const validateTimingOptions = (
  options: DecodeTaSignalOptions,
): Result.Result<{ readonly observedAtMs: number; readonly clockSkewAllowanceMs: number }, TaSignalDecodeError> => {
  if (!Number.isSafeInteger(options.observedAtMs) || options.observedAtMs < 0 || options.observedAtMs > maxEpochMs) {
    return Result.fail(fail('causality', 'observedAtMs must be a safe epoch millisecond integer'))
  }
  const clockSkewAllowanceMs = options.clockSkewAllowanceMs ?? marketFeatureClockSkewAllowanceMs
  if (
    !Number.isSafeInteger(clockSkewAllowanceMs) ||
    clockSkewAllowanceMs < 0 ||
    clockSkewAllowanceMs > maxClockSkewAllowanceMs
  ) {
    return Result.fail(fail('causality', 'clockSkewAllowanceMs must be a bounded non-negative safe integer'))
  }
  return Result.succeed({ observedAtMs: options.observedAtMs, clockSkewAllowanceMs })
}

const decodeMacd = (raw: RawMacdRecord | null): Result.Result<DecodedTaSignalMacd | null, TaSignalDecodeError> => {
  if (raw === null) return Result.succeed(null)
  if (!isFiniteNumber(raw.macd) || !isFiniteNumber(raw.signal) || !isFiniteNumber(raw.hist)) {
    return Result.fail(fail('numeric', 'macd values must be finite numbers'))
  }
  const tolerance = 1e-9 * Math.max(1, Math.abs(raw.macd), Math.abs(raw.signal), Math.abs(raw.hist))
  if (Math.abs(raw.macd - raw.signal - raw.hist) > tolerance) {
    return Result.fail(fail('numeric', 'macd.hist does not match macd - signal'))
  }
  return Result.succeed({
    macd: normalizeZero(raw.macd),
    signal: normalizeZero(raw.signal),
    hist: normalizeZero(raw.hist),
  })
}

const decodeEma = (raw: RawEmaRecord | null): Result.Result<DecodedTaSignalEma | null, TaSignalDecodeError> => {
  if (raw === null) return Result.succeed(null)
  if (!isFiniteNumber(raw.ema12) || !isFiniteNumber(raw.ema26) || raw.ema12 <= 0 || raw.ema26 <= 0) {
    return Result.fail(fail('numeric', 'ema values must be positive finite numbers'))
  }
  return Result.succeed({ ema12: normalizeZero(raw.ema12), ema26: normalizeZero(raw.ema26) })
}

const decodeRsi14 = (raw: number | null): Result.Result<number | null, TaSignalDecodeError> => {
  if (raw === null) return Result.succeed(null)
  if (!isFiniteNumber(raw) || raw < 0 || raw > 100) {
    return Result.fail(fail('numeric', 'rsi14 must be a finite number in [0, 100]'))
  }
  return Result.succeed(normalizeZero(raw))
}

const decodeBollinger = (
  raw: RawBollingerRecord | null,
): Result.Result<DecodedTaSignalBollinger | null, TaSignalDecodeError> => {
  if (raw === null) return Result.succeed(null)
  if (!isFiniteNumber(raw.mid) || !isFiniteNumber(raw.upper) || !isFiniteNumber(raw.lower)) {
    return Result.fail(fail('numeric', 'bollinger values must be finite numbers'))
  }
  if (raw.mid <= 0 || raw.upper < raw.mid || raw.mid < raw.lower) {
    return Result.fail(fail('numeric', 'bollinger bands must satisfy mid > 0 and lower <= mid <= upper'))
  }
  return Result.succeed({
    mid: normalizeZero(raw.mid),
    upper: normalizeZero(raw.upper),
    lower: normalizeZero(raw.lower),
  })
}

const decodeVwap = (raw: RawVwapRecord | null): Result.Result<DecodedTaSignalVwap | null, TaSignalDecodeError> => {
  if (raw === null) return Result.succeed(null)
  if (!isFiniteNumber(raw.session) || raw.session <= 0) {
    return Result.fail(fail('numeric', 'vwap.session must be a positive finite number'))
  }
  if (raw.w5m !== null && (!isFiniteNumber(raw.w5m) || raw.w5m <= 0)) {
    return Result.fail(fail('numeric', 'vwap.w5m must be null or a positive finite number'))
  }
  return Result.succeed({
    session: normalizeZero(raw.session),
    w5m: raw.w5m === null ? null : normalizeZero(raw.w5m),
  })
}

const decodeImbalance = (
  raw: RawImbalanceRecord | null,
): Result.Result<DecodedTaSignalImbalance | null, TaSignalDecodeError> => {
  if (raw === null) return Result.succeed(null)
  if (
    !isFiniteNumber(raw.spread) ||
    !isFiniteNumber(raw.bid_px) ||
    !isFiniteNumber(raw.ask_px) ||
    !isFiniteNumber(raw.bid_sz) ||
    !isFiniteNumber(raw.ask_sz)
  ) {
    return Result.fail(fail('numeric', 'imbalance values must be finite numbers'))
  }
  if (raw.bid_px < 0 || raw.ask_px < 0 || raw.bid_sz < 0 || raw.ask_sz < 0) {
    return Result.fail(fail('numeric', 'imbalance prices and sizes must be non-negative'))
  }
  if ((raw.bid_px === 0 && raw.bid_sz > 0) || (raw.ask_px === 0 && raw.ask_sz > 0)) {
    return Result.fail(fail('numeric', 'imbalance cannot report positive size at a zero price'))
  }
  if (raw.bid_px > 0 && raw.ask_px > 0 && (raw.ask_px < raw.bid_px || raw.spread < 0)) {
    return Result.fail(fail('numeric', 'imbalance quote is crossed'))
  }
  const tolerance = 1e-9 * Math.max(1, Math.abs(raw.ask_px), Math.abs(raw.bid_px))
  if (Math.abs(raw.spread - (raw.ask_px - raw.bid_px)) > tolerance) {
    return Result.fail(fail('numeric', 'imbalance.spread does not match ask_px - bid_px'))
  }
  return Result.succeed({
    spread: normalizeZero(raw.spread),
    bidPx: normalizeZero(raw.bid_px),
    askPx: normalizeZero(raw.ask_px),
    bidSz: normalizeZero(raw.bid_sz),
    askSz: normalizeZero(raw.ask_sz),
  })
}

const decodeRealizedVol = (
  raw: RawRealizedVolRecord | null,
): Result.Result<DecodedTaSignalRealizedVol | null, TaSignalDecodeError> => {
  if (raw === null) return Result.succeed(null)
  if (!isFiniteNumber(raw.w60s) || raw.w60s < 0) {
    return Result.fail(fail('numeric', 'vol_realized.w60s must be a non-negative finite number'))
  }
  return Result.succeed({ w60s: normalizeZero(raw.w60s) })
}

const decodeMicrostructure = (
  raw: RawMicrostructureRecord | null,
  envelopeSymbol: string,
): Result.Result<DecodedTaSignalMicrostructureV1 | null, TaSignalDecodeError> => {
  if (raw === null) return Result.succeed(null)
  if (
    !isStrictNonEmptyString(raw.schema_version) ||
    !isStrictNonEmptyString(raw.symbol) ||
    !isStrictNonEmptyString(raw.horizon) ||
    !isStrictNonEmptyString(raw.uncertainty_band) ||
    !isStrictNonEmptyString(raw.feature_quality_status) ||
    !isStrictNonEmptyString(raw.artifact.model_id) ||
    !isStrictNonEmptyString(raw.artifact.feature_schema_version) ||
    !isStrictNonEmptyString(raw.artifact.training_run_id)
  ) {
    return Result.fail(fail('numeric', 'microstructure_signal_v1 metadata fields must be strict non-empty strings'))
  }
  if (raw.symbol !== envelopeSymbol) {
    return Result.fail(fail('numeric', 'microstructure_signal_v1 symbol differs from envelope symbol'))
  }
  const { up, flat, down } = raw.direction_probabilities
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
    return Result.fail(fail('numeric', 'microstructure_signal_v1 direction probabilities must be valid and sum to 1'))
  }
  if (!isFiniteNumber(raw.expected_spread_impact_bps) || !isFiniteNumber(raw.expected_slippage_bps)) {
    return Result.fail(fail('numeric', 'microstructure_signal_v1 bps estimates must be finite numbers'))
  }
  return Result.succeed({
    schemaVersion: raw.schema_version,
    symbol: raw.symbol,
    horizon: raw.horizon,
    directionProbabilities: {
      up: normalizeZero(up),
      flat: normalizeZero(flat),
      down: normalizeZero(down),
    },
    uncertaintyBand: raw.uncertainty_band,
    expectedSpreadImpactBps: normalizeZero(raw.expected_spread_impact_bps),
    expectedSlippageBps: normalizeZero(raw.expected_slippage_bps),
    featureQualityStatus: raw.feature_quality_status,
    artifact: {
      modelId: raw.artifact.model_id,
      featureSchemaVersion: raw.artifact.feature_schema_version,
      trainingRunId: raw.artifact.training_run_id,
    },
  })
}

export const decodeTaSignalBytes = (
  payload: Uint8Array,
  options: DecodeTaSignalOptions,
): Result.Result<DecodedTaSignal, TaSignalDecodeError> =>
  Result.gen(function* () {
    const timing = yield* validateTimingOptions(options)
    if (!(payload instanceof Uint8Array) || payload.byteLength <= wireHeaderBytes) {
      return yield* Result.fail(fail('framing', 'ta-signals payload must be a framed Avro byte array'))
    }
    const headerView = new DataView(payload.buffer, payload.byteOffset, wireHeaderBytes)
    if (headerView.getUint8(0) !== taSignalWireMagicByte) {
      return yield* Result.fail(fail('framing', 'ta-signals frame must start with Confluent magic byte 0'))
    }
    const schemaId = headerView.getUint32(1, false)
    if (schemaId !== taSignalSchemaId) {
      return yield* Result.fail(fail('framing', `Unsupported ta-signals schema ID ${schemaId}; expected 9`))
    }

    const type = yield* getAvroType()
    const body = Buffer.from(payload.buffer, payload.byteOffset + wireHeaderBytes, payload.byteLength - wireHeaderBytes)
    const decoded = yield* Result.try({
      try: () => type.decode(body, 0),
      catch: (cause) => fail('avro', 'Failed to decode ta-signals Avro binary payload', cause),
    })
    if (decoded.offset !== body.byteLength || decoded.value === undefined) {
      return yield* Result.fail(fail('avro', 'ta-signals Avro payload is truncated or has trailing bytes'))
    }

    const raw = decoded.value
    if (raw.version !== taSignalSupportedEnvelopeVersion) {
      return yield* Result.fail(fail('version', 'Unsupported ta-signals envelope version; expected 2'))
    }
    if (raw.is_final !== true) {
      return yield* Result.fail(fail('finality', 'ta-signals record must be final (is_final === true)'))
    }
    if (raw.source !== taSignalSupportedSource) {
      return yield* Result.fail(fail('source', 'Unsupported ta-signals source; expected "ta"'))
    }
    if (!isEquitySymbol(raw.symbol) || instrumentMarket(raw.symbol) !== MarketKind.Equity) {
      return yield* Result.fail(fail('symbol', 'ta-signals symbol must be a valid US equity symbol'))
    }
    if (options.allowedSymbols !== undefined && !options.allowedSymbols.includes(raw.symbol)) {
      return yield* Result.fail(fail('symbol', `ta-signals symbol ${raw.symbol} is outside allowedSymbols`))
    }
    if (typeof raw.seq !== 'bigint' || raw.seq < 0n || raw.seq > maxInt64) {
      return yield* Result.fail(fail('seq', 'ta-signals seq must be a non-negative signed 64-bit integer'))
    }

    if (raw.window === null) {
      return yield* Result.fail(fail('window', 'ta-signals window must be present'))
    }
    const windowSize =
      raw.window.size === TaSignalWindowSize.PT1S
        ? TaSignalWindowSize.PT1S
        : raw.window.size === TaSignalWindowSize.PT1M
          ? TaSignalWindowSize.PT1M
          : undefined
    if (windowSize === undefined) {
      return yield* Result.fail(fail('window', 'Unsupported ta-signals window size; expected PT1S or PT1M'))
    }
    if (raw.window.step !== windowSize) {
      return yield* Result.fail(fail('window', 'ta-signals window step must equal window size'))
    }
    if (raw.window.start === null || raw.window.end === null) {
      return yield* Result.fail(fail('window', 'ta-signals window start and end must be present'))
    }

    const windowStart = yield* parseInstant(raw.window.start, 'window.start')
    const windowEnd = yield* parseInstant(raw.window.end, 'window.end')
    const event = yield* parseInstant(raw.event_ts, 'event_ts')
    const ingested = yield* parseInstant(raw.ingest_ts, 'ingest_ts')

    const expectedDurationNanos = windowSize === TaSignalWindowSize.PT1S ? oneSecondNanos : oneMinuteNanos
    if (
      windowEnd.nanos - windowStart.nanos !== expectedDurationNanos ||
      windowStart.nanos % expectedDurationNanos !== 0n
    ) {
      return yield* Result.fail(fail('window', `ta-signals ${windowSize} window must be aligned and exact`))
    }
    const expectedEventNanos = windowSize === TaSignalWindowSize.PT1S ? windowEnd.nanos : windowStart.nanos
    if (event.nanos !== expectedEventNanos) {
      return yield* Result.fail(
        fail(
          'window',
          windowSize === TaSignalWindowSize.PT1S
            ? 'ta-signals PT1S event_ts must equal window.end'
            : 'ta-signals PT1M event_ts must equal window.start',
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
    const observedLimitNanos = BigInt(timing.observedAtMs + timing.clockSkewAllowanceMs) * nanosPerMs + 999_999n
    if (ingested.nanos + skewNanos < windowEnd.nanos) {
      return yield* Result.fail(fail('causality', 'ta-signals ingest_ts precedes window close beyond clock skew'))
    }
    if (
      windowEnd.nanos > observedLimitNanos ||
      event.nanos > observedLimitNanos ||
      ingested.nanos > observedLimitNanos
    ) {
      return yield* Result.fail(fail('causality', 'ta-signals timestamp is in the future relative to observedAtMs'))
    }

    const macd = yield* decodeMacd(raw.macd)
    const ema = yield* decodeEma(raw.ema)
    const rsi14 = yield* decodeRsi14(raw.rsi14)
    const boll = yield* decodeBollinger(raw.boll)
    const vwap = yield* decodeVwap(raw.vwap)
    const imbalance = yield* decodeImbalance(raw.imbalance)
    const volRealized = yield* decodeRealizedVol(raw.vol_realized)
    const microstructureSignalV1 = yield* decodeMicrostructure(raw.microstructure_signal_v1, raw.symbol)

    return {
      schemaId: taSignalSchemaId,
      schemaVersion: taSignalSchemaVersion,
      envelopeVersion: taSignalSupportedEnvelopeVersion,
      source: taSignalSupportedSource,
      isFinal: true,
      symbol: raw.symbol,
      seq: raw.seq.toString(),
      eventAt: event.canonical,
      eventAtMs: event.millis,
      ingestedAt: ingested.canonical,
      ingestedAtMs: ingested.millis,
      session: startSession,
      sessionDate,
      window: {
        size: windowSize,
        step: windowSize,
        startAt: windowStart.canonical,
        startAtMs: windowStart.millis,
        endAt: windowEnd.canonical,
        endAtMs: windowEnd.millis,
      },
      macd,
      ema,
      rsi14,
      boll,
      vwap,
      imbalance,
      volRealized,
      microstructureSignalV1,
    }
  })

export const decodeTaSignalKafkaRecord = (
  record: KafkaBinaryRecord,
  options: DecodeTaSignalOptions,
): Result.Result<DecodedTaSignalRecord, TaSignalDecodeError> =>
  Result.gen(function* () {
    const timing = yield* validateTimingOptions(options)
    if (record.topic !== taSignalsTopic) {
      return yield* Result.fail(fail('transport', `Unexpected ta-signals topic ${record.topic}`))
    }
    if (!Number.isSafeInteger(record.partition) || record.partition < 0 || record.partition > maxKafkaPartition) {
      return yield* Result.fail(fail('transport', 'ta-signals Kafka partition is outside the valid domain'))
    }
    if (!canonicalOffsetPattern.test(record.offset) || BigInt(record.offset) > maxInt64) {
      return yield* Result.fail(fail('transport', 'ta-signals Kafka offset is invalid or exceeds int64'))
    }
    // Flink SignalSerializationSchema writes event time (window.start for PT1M, window.end for PT1S) to ProducerRecord.timestamp.
    if (
      record.timestampMs !== undefined &&
      (!Number.isSafeInteger(record.timestampMs) ||
        record.timestampMs < 0 ||
        record.timestampMs > maxEpochMs ||
        record.timestampMs > timing.observedAtMs + timing.clockSkewAllowanceMs)
    ) {
      return yield* Result.fail(fail('transport', 'ta-signals Kafka timestampMs is invalid or in the future'))
    }
    const signal = yield* decodeTaSignalBytes(record.value, options)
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
