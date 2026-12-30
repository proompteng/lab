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
  readonly source: typeof taSignalSupportedSource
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
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const fail = (reason: MarketFeatureFailure['reason'], message: string, cause?: unknown): MarketFeatureFailure =>
  new MarketFeatureFailure({ reason, message, ...(cause === undefined ? {} : { cause }) })

interface AvroCursor {
  readonly bytes: Uint8Array
  readonly view: DataView
  offset: number
}

type AvroReader = (cursor: AvroCursor) => Result.Result<unknown, MarketFeatureFailure>

interface CompiledRecordField {
  readonly name: string
  readonly read: AvroReader
}

const avroPrimitives = new Set(['null', 'boolean', 'int', 'long', 'float', 'double', 'bytes', 'string'])

const resolveRecordName = (
  rawName: unknown,
  rawNamespace: unknown,
  enclosingNamespace: string,
): Result.Result<{ readonly fullname: string; readonly namespace: string }, MarketFeatureFailure> => {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    return Result.fail(fail('schema', 'Avro record schema requires a non-empty string name'))
  }
  const dotIndex = rawName.lastIndexOf('.')
  if (dotIndex >= 0) {
    return Result.succeed({ fullname: rawName, namespace: rawName.slice(0, dotIndex) })
  }
  const namespace = typeof rawNamespace === 'string' ? rawNamespace : enclosingNamespace
  const fullname = namespace.length > 0 ? `${namespace}.${rawName}` : rawName
  return Result.succeed({ fullname, namespace })
}

const toAvroParsingCanonicalForm = (
  schema: unknown,
  enclosingNamespace: string,
  knownNames: Set<string>,
): Result.Result<string, MarketFeatureFailure> => {
  if (typeof schema === 'string') {
    if (avroPrimitives.has(schema)) return Result.succeed(JSON.stringify(schema))
    const resolved =
      schema.includes('.') || enclosingNamespace.length === 0 ? schema : `${enclosingNamespace}.${schema}`
    if (!knownNames.has(resolved)) {
      return Result.fail(fail('schema', `Unknown Avro schema type reference ${resolved}`))
    }
    return Result.succeed(JSON.stringify(resolved))
  }
  if (Array.isArray(schema)) {
    const branches: string[] = []
    for (const branch of schema) {
      const rendered = toAvroParsingCanonicalForm(branch, enclosingNamespace, knownNames)
      if (Result.isFailure(rendered)) return rendered
      branches.push(rendered.success)
    }
    return Result.succeed(`[${branches.join(',')}]`)
  }
  if (!isRecordObject(schema)) {
    return Result.fail(fail('schema', 'Invalid Avro schema node'))
  }
  const schemaType = schema['type']
  if (typeof schemaType === 'string' && avroPrimitives.has(schemaType)) {
    return Result.succeed(JSON.stringify(schemaType))
  }
  if (schemaType !== 'record') {
    return Result.fail(fail('schema', `Unsupported Avro schema type ${String(schemaType)}`))
  }
  const nameResult = resolveRecordName(schema['name'], schema['namespace'], enclosingNamespace)
  if (Result.isFailure(nameResult)) return Result.fail(nameResult.failure)
  const { fullname, namespace } = nameResult.success
  if (knownNames.has(fullname)) {
    return Result.fail(fail('schema', `Duplicate Avro record name ${fullname}`))
  }
  knownNames.add(fullname)
  const rawFields = schema['fields']
  if (!Array.isArray(rawFields)) {
    return Result.fail(fail('schema', `Avro record ${fullname} is missing fields array`))
  }
  const renderedFields: string[] = []
  for (const field of rawFields) {
    if (!isRecordObject(field) || typeof field['name'] !== 'string' || field['name'].length === 0) {
      return Result.fail(fail('schema', `Avro record ${fullname} has an invalid field definition`))
    }
    const fieldType = toAvroParsingCanonicalForm(field['type'], namespace, knownNames)
    if (Result.isFailure(fieldType)) return fieldType
    renderedFields.push(`{"name":${JSON.stringify(field['name'])},"type":${fieldType.success}}`)
  }
  return Result.succeed(`{"name":${JSON.stringify(fullname)},"type":"record","fields":[${renderedFields.join(',')}]}`)
}

const readZigZagVarint = (
  cursor: AvroCursor,
  maxBytes: number,
  lastByteMask: number,
  label: 'int' | 'long',
): Result.Result<bigint, MarketFeatureFailure> => {
  let result = 0n
  let shift = 0n
  for (let index = 0; index < maxBytes; index += 1) {
    const byte = cursor.bytes[cursor.offset]
    if (byte === undefined) {
      return Result.fail(fail('schema', `Truncated Avro ${label} varint`))
    }
    cursor.offset += 1
    if (index === maxBytes - 1 && (byte & ~lastByteMask) !== 0) {
      return Result.fail(
        fail('schema', `Avro ${label} varint overflows ${maxBytes === 5 ? 32 : 64}-bit signed integer`),
      )
    }
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) {
      return Result.succeed((result >> 1n) ^ -(result & 1n))
    }
    shift += 7n
  }
  return Result.fail(fail('schema', `Avro ${label} varint exceeds maximum byte length`))
}

const readAvroNull: AvroReader = () => Result.succeed(null)

const readAvroBoolean: AvroReader = (cursor) => {
  const byte = cursor.bytes[cursor.offset]
  if (byte === undefined) {
    return Result.fail(fail('schema', 'Truncated Avro boolean'))
  }
  cursor.offset += 1
  if (byte !== 0 && byte !== 1) {
    return Result.fail(fail('schema', `Invalid Avro boolean byte ${byte}`))
  }
  return Result.succeed(byte === 1)
}

const readAvroInt: AvroReader = (cursor) =>
  readZigZagVarint(cursor, 5, 0x0f, 'int').pipe(Result.map((value) => Number(value)))

const readAvroLong: AvroReader = (cursor) => readZigZagVarint(cursor, 10, 0x01, 'long')

const readAvroDouble: AvroReader = (cursor) => {
  if (cursor.offset + 8 > cursor.bytes.byteLength) {
    return Result.fail(fail('schema', 'Truncated Avro double'))
  }
  const value = cursor.view.getFloat64(cursor.offset, true)
  cursor.offset += 8
  return Result.succeed(value)
}

const readAvroString: AvroReader = (cursor) => {
  const lengthResult = readZigZagVarint(cursor, 10, 0x01, 'long')
  if (Result.isFailure(lengthResult)) return lengthResult
  const lengthBig = lengthResult.success
  const remaining = cursor.bytes.byteLength - cursor.offset
  if (lengthBig < 0n || lengthBig > BigInt(remaining)) {
    return Result.fail(fail('schema', 'Avro string length is negative or exceeds remaining payload bytes'))
  }
  const length = Number(lengthBig)
  const slice = cursor.bytes.subarray(cursor.offset, cursor.offset + length)
  cursor.offset += length
  return Result.try({
    try: () => utf8Decoder.decode(slice),
    catch: (cause) => fail('schema', 'Avro string contains invalid UTF-8 bytes', cause),
  })
}

const compileAvroReader = (
  schema: unknown,
  enclosingNamespace: string,
  namedReaders: Map<string, AvroReader>,
): Result.Result<AvroReader, MarketFeatureFailure> => {
  if (typeof schema === 'string') {
    switch (schema) {
      case 'null':
        return Result.succeed(readAvroNull)
      case 'boolean':
        return Result.succeed(readAvroBoolean)
      case 'int':
        return Result.succeed(readAvroInt)
      case 'long':
        return Result.succeed(readAvroLong)
      case 'double':
        return Result.succeed(readAvroDouble)
      case 'string':
        return Result.succeed(readAvroString)
      default: {
        const resolved =
          schema.includes('.') || enclosingNamespace.length === 0 ? schema : `${enclosingNamespace}.${schema}`
        const named = namedReaders.get(resolved)
        if (named === undefined) {
          return Result.fail(fail('schema', `Unsupported or unknown Avro schema type ${resolved}`))
        }
        return Result.succeed(named)
      }
    }
  }
  if (Array.isArray(schema)) {
    if (schema.length === 0) {
      return Result.fail(fail('schema', 'Avro union schema cannot be empty'))
    }
    const branchReaders: AvroReader[] = []
    for (const branch of schema) {
      const compiledBranch = compileAvroReader(branch, enclosingNamespace, namedReaders)
      if (Result.isFailure(compiledBranch)) return compiledBranch
      branchReaders.push(compiledBranch.success)
    }
    const maxBranchIndex = BigInt(branchReaders.length)
    return Result.succeed((cursor) => {
      const indexResult = readZigZagVarint(cursor, 10, 0x01, 'long')
      if (Result.isFailure(indexResult)) return indexResult
      const indexBig = indexResult.success
      if (indexBig < 0n || indexBig >= maxBranchIndex) {
        return Result.fail(fail('schema', 'Avro union branch index is out of range'))
      }
      const reader = branchReaders[Number(indexBig)]
      if (reader === undefined) {
        return Result.fail(fail('schema', 'Avro union branch reader is missing'))
      }
      return reader(cursor)
    })
  }
  if (!isRecordObject(schema)) {
    return Result.fail(fail('schema', 'Invalid Avro schema node'))
  }
  const schemaType = schema['type']
  if (typeof schemaType === 'string' && avroPrimitives.has(schemaType)) {
    return compileAvroReader(schemaType, enclosingNamespace, namedReaders)
  }
  if (schemaType !== 'record') {
    return Result.fail(fail('schema', `Unsupported Avro schema type ${String(schemaType)}`))
  }
  const nameResult = resolveRecordName(schema['name'], schema['namespace'], enclosingNamespace)
  if (Result.isFailure(nameResult)) return Result.fail(nameResult.failure)
  const { fullname, namespace } = nameResult.success
  if (namedReaders.has(fullname)) {
    return Result.fail(fail('schema', `Duplicate Avro record name ${fullname}`))
  }
  const rawFields = schema['fields']
  if (!Array.isArray(rawFields)) {
    return Result.fail(fail('schema', `Avro record ${fullname} is missing fields array`))
  }
  const compiledFields: CompiledRecordField[] = []
  const recordReader: AvroReader = (cursor) => {
    const out: Record<string, unknown> = {}
    for (const field of compiledFields) {
      const fieldResult = field.read(cursor)
      if (Result.isFailure(fieldResult)) return fieldResult
      out[field.name] = fieldResult.success
    }
    return Result.succeed(out)
  }
  namedReaders.set(fullname, recordReader)
  for (const field of rawFields) {
    if (!isRecordObject(field) || typeof field['name'] !== 'string' || field['name'].length === 0) {
      return Result.fail(fail('schema', `Avro record ${fullname} has an invalid field definition`))
    }
    const fieldReader = compileAvroReader(field['type'], namespace, namedReaders)
    if (Result.isFailure(fieldReader)) return fieldReader
    compiledFields.push({ name: field['name'], read: fieldReader.success })
  }
  return Result.succeed(recordReader)
}

interface CompiledTaSignalSchema {
  readonly reader: AvroReader
  readonly fingerprintSha256: string
}

const compileTaSignalSchema = (): Result.Result<CompiledTaSignalSchema, MarketFeatureFailure> => {
  const canonicalForm = toAvroParsingCanonicalForm(taSignalAvroSchema, '', new Set<string>())
  if (Result.isFailure(canonicalForm)) return Result.fail(canonicalForm.failure)
  const reader = compileAvroReader(taSignalAvroSchema, '', new Map<string, AvroReader>())
  if (Result.isFailure(reader)) return Result.fail(reader.failure)
  const fingerprintSha256 = createHash('sha256').update(canonicalForm.success, 'utf8').digest('hex')
  return Result.succeed({ reader: reader.success, fingerprintSha256 })
}

const compiledSchemaResult = compileTaSignalSchema()

export const getTaSignalAvroSchemaFingerprintSha256 = (): string => {
  if (Result.isFailure(compiledSchemaResult)) throw compiledSchemaResult.failure
  return compiledSchemaResult.success.fingerprintSha256
}

const expectString = (value: unknown, label: string): Result.Result<string, MarketFeatureFailure> =>
  typeof value === 'string'
    ? Result.succeed(value)
    : Result.fail(fail('schema', `Decoded ta-signals field ${label} must be a string`))

const expectNullableString = (value: unknown, label: string): Result.Result<string | null, MarketFeatureFailure> =>
  value === null || typeof value === 'string'
    ? Result.succeed(value)
    : Result.fail(fail('schema', `Decoded ta-signals field ${label} must be null or a string`))

const expectNullableBoolean = (value: unknown, label: string): Result.Result<boolean | null, MarketFeatureFailure> =>
  value === null || typeof value === 'boolean'
    ? Result.succeed(value)
    : Result.fail(fail('schema', `Decoded ta-signals field ${label} must be null or a boolean`))

const expectNumber = (value: unknown, label: string): Result.Result<number, MarketFeatureFailure> =>
  typeof value === 'number'
    ? Result.succeed(value)
    : Result.fail(fail('schema', `Decoded ta-signals field ${label} must be a number`))

const expectNullableNumber = (value: unknown, label: string): Result.Result<number | null, MarketFeatureFailure> =>
  value === null || typeof value === 'number'
    ? Result.succeed(value)
    : Result.fail(fail('schema', `Decoded ta-signals field ${label} must be null or a number`))

const expectNullableInt = (value: unknown, label: string): Result.Result<number | null, MarketFeatureFailure> =>
  value === null || (typeof value === 'number' && Number.isInteger(value))
    ? Result.succeed(value)
    : Result.fail(fail('schema', `Decoded ta-signals field ${label} must be null or an integer`))

const expectBigInt = (value: unknown, label: string): Result.Result<bigint, MarketFeatureFailure> =>
  typeof value === 'bigint'
    ? Result.succeed(value)
    : Result.fail(fail('schema', `Decoded ta-signals field ${label} must be a 64-bit integer`))

const expectNullableRecord = (
  value: unknown,
  label: string,
): Result.Result<Readonly<Record<string, unknown>> | null, MarketFeatureFailure> =>
  value === null
    ? Result.succeed(null)
    : isRecordObject(value)
      ? Result.succeed(value)
      : Result.fail(fail('schema', `Decoded ta-signals field ${label} must be null or a record`))

const narrowRawWindow = (value: unknown): Result.Result<RawWindowRecord | null, MarketFeatureFailure> =>
  Result.gen(function* () {
    const record = yield* expectNullableRecord(value, 'window')
    if (record === null) return null
    return {
      size: yield* expectString(record['size'], 'window.size'),
      step: yield* expectNullableString(record['step'], 'window.step'),
      start: yield* expectNullableString(record['start'], 'window.start'),
      end: yield* expectNullableString(record['end'], 'window.end'),
    }
  })

const narrowRawMacd = (value: unknown): Result.Result<RawMacdRecord | null, MarketFeatureFailure> =>
  Result.gen(function* () {
    const record = yield* expectNullableRecord(value, 'macd')
    if (record === null) return null
    return {
      macd: yield* expectNumber(record['macd'], 'macd.macd'),
      signal: yield* expectNumber(record['signal'], 'macd.signal'),
      hist: yield* expectNumber(record['hist'], 'macd.hist'),
    }
  })

const narrowRawEma = (value: unknown): Result.Result<RawEmaRecord | null, MarketFeatureFailure> =>
  Result.gen(function* () {
    const record = yield* expectNullableRecord(value, 'ema')
    if (record === null) return null
    return {
      ema12: yield* expectNumber(record['ema12'], 'ema.ema12'),
      ema26: yield* expectNumber(record['ema26'], 'ema.ema26'),
    }
  })

const narrowRawBollinger = (value: unknown): Result.Result<RawBollingerRecord | null, MarketFeatureFailure> =>
  Result.gen(function* () {
    const record = yield* expectNullableRecord(value, 'boll')
    if (record === null) return null
    return {
      mid: yield* expectNumber(record['mid'], 'boll.mid'),
      upper: yield* expectNumber(record['upper'], 'boll.upper'),
      lower: yield* expectNumber(record['lower'], 'boll.lower'),
    }
  })

const narrowRawVwap = (value: unknown): Result.Result<RawVwapRecord | null, MarketFeatureFailure> =>
  Result.gen(function* () {
    const record = yield* expectNullableRecord(value, 'vwap')
    if (record === null) return null
    return {
      session: yield* expectNumber(record['session'], 'vwap.session'),
      w5m: yield* expectNullableNumber(record['w5m'], 'vwap.w5m'),
    }
  })

const narrowRawImbalance = (value: unknown): Result.Result<RawImbalanceRecord | null, MarketFeatureFailure> =>
  Result.gen(function* () {
    const record = yield* expectNullableRecord(value, 'imbalance')
    if (record === null) return null
    return {
      spread: yield* expectNumber(record['spread'], 'imbalance.spread'),
      bid_px: yield* expectNumber(record['bid_px'], 'imbalance.bid_px'),
      ask_px: yield* expectNumber(record['ask_px'], 'imbalance.ask_px'),
      bid_sz: yield* expectNumber(record['bid_sz'], 'imbalance.bid_sz'),
      ask_sz: yield* expectNumber(record['ask_sz'], 'imbalance.ask_sz'),
    }
  })

const narrowRawRealizedVol = (value: unknown): Result.Result<RawRealizedVolRecord | null, MarketFeatureFailure> =>
  Result.gen(function* () {
    const record = yield* expectNullableRecord(value, 'vol_realized')
    if (record === null) return null
    return {
      w60s: yield* expectNumber(record['w60s'], 'vol_realized.w60s'),
    }
  })

const narrowRawMicrostructure = (value: unknown): Result.Result<RawMicrostructureRecord | null, MarketFeatureFailure> =>
  Result.gen(function* () {
    const record = yield* expectNullableRecord(value, 'microstructure_signal_v1')
    if (record === null) return null
    const probs = yield* expectNullableRecord(
      record['direction_probabilities'],
      'microstructure_signal_v1.direction_probabilities',
    )
    const artifact = yield* expectNullableRecord(record['artifact'], 'microstructure_signal_v1.artifact')
    if (probs === null || artifact === null) {
      return yield* Result.fail(fail('schema', 'microstructure_signal_v1 nested records must be present'))
    }
    return {
      schema_version: yield* expectString(record['schema_version'], 'microstructure_signal_v1.schema_version'),
      symbol: yield* expectString(record['symbol'], 'microstructure_signal_v1.symbol'),
      horizon: yield* expectString(record['horizon'], 'microstructure_signal_v1.horizon'),
      direction_probabilities: {
        up: yield* expectNumber(probs['up'], 'microstructure_signal_v1.direction_probabilities.up'),
        flat: yield* expectNumber(probs['flat'], 'microstructure_signal_v1.direction_probabilities.flat'),
        down: yield* expectNumber(probs['down'], 'microstructure_signal_v1.direction_probabilities.down'),
      },
      uncertainty_band: yield* expectString(record['uncertainty_band'], 'microstructure_signal_v1.uncertainty_band'),
      expected_spread_impact_bps: yield* expectNumber(
        record['expected_spread_impact_bps'],
        'microstructure_signal_v1.expected_spread_impact_bps',
      ),
      expected_slippage_bps: yield* expectNumber(
        record['expected_slippage_bps'],
        'microstructure_signal_v1.expected_slippage_bps',
      ),
      feature_quality_status: yield* expectString(
        record['feature_quality_status'],
        'microstructure_signal_v1.feature_quality_status',
      ),
      artifact: {
        model_id: yield* expectString(artifact['model_id'], 'microstructure_signal_v1.artifact.model_id'),
        feature_schema_version: yield* expectString(
          artifact['feature_schema_version'],
          'microstructure_signal_v1.artifact.feature_schema_version',
        ),
        training_run_id: yield* expectString(
          artifact['training_run_id'],
          'microstructure_signal_v1.artifact.training_run_id',
        ),
      },
    }
  })

const narrowRawTaSignal = (value: unknown): Result.Result<RawTaSignalRecord, MarketFeatureFailure> =>
  Result.gen(function* () {
    if (!isRecordObject(value)) {
      return yield* Result.fail(fail('schema', 'Decoded ta-signals payload must be a record'))
    }
    return {
      ingest_ts: yield* expectString(value['ingest_ts'], 'ingest_ts'),
      event_ts: yield* expectString(value['event_ts'], 'event_ts'),
      symbol: yield* expectString(value['symbol'], 'symbol'),
      seq: yield* expectBigInt(value['seq'], 'seq'),
      is_final: yield* expectNullableBoolean(value['is_final'], 'is_final'),
      source: yield* expectNullableString(value['source'], 'source'),
      window: yield* narrowRawWindow(value['window']),
      macd: yield* narrowRawMacd(value['macd']),
      ema: yield* narrowRawEma(value['ema']),
      rsi14: yield* expectNullableNumber(value['rsi14'], 'rsi14'),
      boll: yield* narrowRawBollinger(value['boll']),
      vwap: yield* narrowRawVwap(value['vwap']),
      imbalance: yield* narrowRawImbalance(value['imbalance']),
      vol_realized: yield* narrowRawRealizedVol(value['vol_realized']),
      microstructure_signal_v1: yield* narrowRawMicrostructure(value['microstructure_signal_v1']),
      version: yield* expectNullableInt(value['version'], 'version'),
    }
  })

const normalizeZero = (value: number): number => (value === 0 ? 0 : value)

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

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

const decodeMacd = (raw: RawMacdRecord | null): Result.Result<TaSignalMacd | null, MarketFeatureFailure> => {
  if (raw === null) return Result.succeed(null)
  if (!isFiniteNumber(raw.macd) || !isFiniteNumber(raw.signal) || !isFiniteNumber(raw.hist)) {
    return Result.fail(fail('input', 'macd values must be finite numbers'))
  }
  const tolerance = 1e-9 * Math.max(1, Math.abs(raw.macd), Math.abs(raw.signal), Math.abs(raw.hist))
  if (Math.abs(raw.macd - raw.signal - raw.hist) > tolerance) {
    return Result.fail(fail('input', 'macd.hist does not match macd - signal'))
  }
  return Result.succeed({
    macd: normalizeZero(raw.macd),
    signal: normalizeZero(raw.signal),
    hist: normalizeZero(raw.hist),
  })
}

const decodeEma = (raw: RawEmaRecord | null): Result.Result<TaSignalEma | null, MarketFeatureFailure> => {
  if (raw === null) return Result.succeed(null)
  if (!isFiniteNumber(raw.ema12) || !isFiniteNumber(raw.ema26) || raw.ema12 <= 0 || raw.ema26 <= 0) {
    return Result.fail(fail('input', 'ema values must be positive finite numbers'))
  }
  return Result.succeed({ ema12: normalizeZero(raw.ema12), ema26: normalizeZero(raw.ema26) })
}

const decodeRsi14 = (raw: number | null): Result.Result<number | null, MarketFeatureFailure> => {
  if (raw === null) return Result.succeed(null)
  if (!isFiniteNumber(raw) || raw < 0 || raw > 100) {
    return Result.fail(fail('input', 'rsi14 must be a finite number in [0, 100]'))
  }
  return Result.succeed(normalizeZero(raw))
}

const decodeBollinger = (
  raw: RawBollingerRecord | null,
): Result.Result<TaSignalBollinger | null, MarketFeatureFailure> => {
  if (raw === null) return Result.succeed(null)
  if (!isFiniteNumber(raw.mid) || !isFiniteNumber(raw.upper) || !isFiniteNumber(raw.lower)) {
    return Result.fail(fail('input', 'bollinger values must be finite numbers'))
  }
  if (raw.mid <= 0 || raw.upper < raw.mid || raw.mid < raw.lower) {
    return Result.fail(fail('input', 'bollinger bands must satisfy mid > 0 and lower <= mid <= upper'))
  }
  return Result.succeed({
    mid: normalizeZero(raw.mid),
    upper: normalizeZero(raw.upper),
    lower: normalizeZero(raw.lower),
  })
}

const decodeVwap = (raw: RawVwapRecord | null): Result.Result<TaSignalVwap | null, MarketFeatureFailure> => {
  if (raw === null) return Result.succeed(null)
  if (!isFiniteNumber(raw.session) || raw.session <= 0) {
    return Result.fail(fail('input', 'vwap.session must be a positive finite number'))
  }
  if (raw.w5m !== null && (!isFiniteNumber(raw.w5m) || raw.w5m <= 0)) {
    return Result.fail(fail('input', 'vwap.w5m must be null or a positive finite number'))
  }
  return Result.succeed({
    session: normalizeZero(raw.session),
    w5m: raw.w5m === null ? null : normalizeZero(raw.w5m),
  })
}

const decodeImbalance = (
  raw: RawImbalanceRecord | null,
): Result.Result<TaSignalImbalance | null, MarketFeatureFailure> => {
  if (raw === null) return Result.succeed(null)
  if (
    !isFiniteNumber(raw.spread) ||
    !isFiniteNumber(raw.bid_px) ||
    !isFiniteNumber(raw.ask_px) ||
    !isFiniteNumber(raw.bid_sz) ||
    !isFiniteNumber(raw.ask_sz)
  ) {
    return Result.fail(fail('input', 'imbalance values must be finite numbers'))
  }
  if (raw.bid_px < 0 || raw.ask_px < 0 || raw.bid_sz < 0 || raw.ask_sz < 0) {
    return Result.fail(fail('input', 'imbalance prices and sizes must be non-negative'))
  }
  if ((raw.bid_px === 0 && raw.bid_sz > 0) || (raw.ask_px === 0 && raw.ask_sz > 0)) {
    return Result.fail(fail('input', 'imbalance cannot report positive size at a zero price'))
  }
  if (raw.bid_px > 0 && raw.ask_px > 0 && (raw.ask_px < raw.bid_px || raw.spread < 0)) {
    return Result.fail(fail('input', 'imbalance quote is crossed'))
  }
  const tolerance = 1e-9 * Math.max(1, Math.abs(raw.ask_px), Math.abs(raw.bid_px))
  if (Math.abs(raw.spread - (raw.ask_px - raw.bid_px)) > tolerance) {
    return Result.fail(fail('input', 'imbalance.spread does not match ask_px - bid_px'))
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
): Result.Result<TaSignalRealizedVol | null, MarketFeatureFailure> => {
  if (raw === null) return Result.succeed(null)
  if (!isFiniteNumber(raw.w60s) || raw.w60s < 0) {
    return Result.fail(fail('input', 'vol_realized.w60s must be a non-negative finite number'))
  }
  return Result.succeed({ w60s: normalizeZero(raw.w60s) })
}

const decodeMicrostructure = (
  raw: RawMicrostructureRecord | null,
  envelopeSymbol: string,
): Result.Result<TaSignalMicrostructureV1 | null, MarketFeatureFailure> => {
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
    return Result.fail(fail('input', 'microstructure_signal_v1 metadata fields must be strict non-empty strings'))
  }
  if (raw.symbol !== envelopeSymbol) {
    return Result.fail(fail('input', 'microstructure_signal_v1 symbol differs from envelope symbol'))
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
    return Result.fail(fail('input', 'microstructure_signal_v1 direction probabilities must be valid and sum to 1'))
  }
  if (!isFiniteNumber(raw.expected_spread_impact_bps) || !isFiniteNumber(raw.expected_slippage_bps)) {
    return Result.fail(fail('input', 'microstructure_signal_v1 bps estimates must be finite numbers'))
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

export const decodeTaSignal = (
  bytes: Buffer | Uint8Array,
  options?: DecodeTaSignalOptions,
): Result.Result<TaSignal, MarketFeatureFailure> =>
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

    const compiled = yield* compiledSchemaResult
    const body = bytes.subarray(wireHeaderBytes)
    const cursor: AvroCursor = {
      bytes: body,
      view: new DataView(body.buffer, body.byteOffset, body.byteLength),
      offset: 0,
    }
    const decodedValue = yield* compiled.reader(cursor)
    if (cursor.offset !== body.byteLength) {
      return yield* Result.fail(fail('schema', 'ta-signals Avro payload is truncated or has trailing bytes'))
    }

    const raw = yield* narrowRawTaSignal(decodedValue)
    if (raw.version !== taSignalSupportedEnvelopeVersion) {
      return yield* Result.fail(fail('identity', 'Unsupported ta-signals envelope version; expected 2'))
    }
    if (raw.is_final !== true) {
      return yield* Result.fail(fail('identity', 'ta-signals record must be final (is_final === true)'))
    }
    if (raw.source !== taSignalSupportedSource) {
      return yield* Result.fail(fail('identity', 'Unsupported ta-signals source; expected "ta"'))
    }
    if (!isEquitySymbol(raw.symbol) || instrumentMarket(raw.symbol) !== MarketKind.Equity) {
      return yield* Result.fail(fail('identity', 'ta-signals symbol must be a valid US equity symbol'))
    }
    if (options?.allowedSymbols !== undefined && !options.allowedSymbols.includes(raw.symbol)) {
      return yield* Result.fail(fail('identity', `ta-signals symbol ${raw.symbol} is outside allowedSymbols`))
    }
    if (typeof raw.seq !== 'bigint' || raw.seq < 0n || raw.seq > maxInt64) {
      return yield* Result.fail(fail('input', 'ta-signals seq must be a non-negative signed 64-bit integer'))
    }

    if (raw.window === null) {
      return yield* Result.fail(fail('window', 'ta-signals window must be present'))
    }
    const windowSize: TaSignalWindowSize | undefined =
      raw.window.size === 'PT1S' ? 'PT1S' : raw.window.size === 'PT1M' ? 'PT1M' : undefined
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

    const ema = yield* decodeEma(raw.ema)
    const macd = yield* decodeMacd(raw.macd)
    const rsi14 = yield* decodeRsi14(raw.rsi14)
    const boll = yield* decodeBollinger(raw.boll)
    const vwap = yield* decodeVwap(raw.vwap)
    const volRealized = yield* decodeRealizedVol(raw.vol_realized)
    const imbalance = yield* decodeImbalance(raw.imbalance)
    const microstructureSignalV1 = yield* decodeMicrostructure(raw.microstructure_signal_v1, raw.symbol)

    return {
      schemaId: taSignalSchemaId,
      schemaVersion: taSignalSchemaVersion,
      version: taSignalSupportedEnvelopeVersion,
      isFinal: true,
      source: taSignalSupportedSource,
      symbol: raw.symbol,
      seq: raw.seq.toString(),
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
      ema,
      macd,
      rsi14,
      boll,
      vwap,
      volRealized,
      imbalance,
      microstructureSignalV1,
    }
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
    if (!Number.isSafeInteger(record.partition) || record.partition < 0 || record.partition > maxKafkaPartition) {
      return yield* Result.fail(fail('input', 'ta-signals Kafka partition is outside the valid domain'))
    }
    if (!canonicalOffsetPattern.test(record.offset) || BigInt(record.offset) > maxInt64) {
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
