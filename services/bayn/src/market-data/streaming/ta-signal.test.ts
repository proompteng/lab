import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Result } from 'effect'

import {
  decodeTaSignalBytes,
  decodeTaSignalKafkaRecord,
  getTaSignalAvroSchemaFingerprintSha256,
  taSignalAvroSchema,
  taSignalSchemaId,
  taSignalSchemaVersion,
  taSignalSupportedEnvelopeVersion,
  taSignalSupportedSource,
  taSignalsTopic,
  taSignalWireMagicByte,
  TaSignalWindowSize,
  type DecodedTaSignal,
  type DecodeTaSignalOptions,
  type KafkaBinaryRecord,
} from './ta-signal'

interface AvscTypeLike {
  toBuffer(value: unknown): Buffer
  equals(other: AvscTypeLike): boolean
  fingerprint(algorithm: string): Buffer
}

interface AvscLike {
  readonly Type: {
    forSchema(
      schema: unknown,
      options: {
        readonly wrapUnions: boolean
        readonly registry: Readonly<Record<string, unknown>>
      },
    ): AvscTypeLike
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

const repoRoot = resolve(import.meta.dir, '../../../../..')
const canonicalSchemaPath = join(
  repoRoot,
  'services/dorvud/technical-analysis/src/main/resources/schemas/ta-signals.avsc',
)
const docsSchemaPath = join(repoRoot, 'docs/torghut/schemas/ta-signals.avsc')
const canonicalSchemaRaw: unknown = JSON.parse(readFileSync(canonicalSchemaPath, 'utf8'))
const docsSchemaRaw: unknown = JSON.parse(readFileSync(docsSchemaPath, 'utf8'))

const loadAvsc = (): AvscLike => {
  const req = createRequire(import.meta.url)
  const kafkaEntry = realpathSync(req.resolve('@platformatic/kafka'))
  const kafkaReq = createRequire(kafkaEntry)
  return kafkaReq('avsc') as AvscLike
}

const avsc = loadAvsc()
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

const makeAvroType = (schema: unknown): AvscTypeLike =>
  avsc.Type.forSchema(schema, { wrapUnions: false, registry: { long: bigIntLongType } })

const canonicalType = makeAvroType(canonicalSchemaRaw)
const docsType = makeAvroType(docsSchemaRaw)

interface RawSignalFixture {
  ingest_ts: string
  event_ts: string
  symbol: string
  seq: bigint
  is_final: boolean | null
  source: string | null
  window: {
    size: string
    step: string | null
    start: string | null
    end: string | null
  } | null
  macd: { macd: number; signal: number; hist: number } | null
  ema: { ema12: number; ema26: number } | null
  rsi14: number | null
  boll: { mid: number; upper: number; lower: number } | null
  vwap: { session: number; w5m: number | null } | null
  imbalance: {
    spread: number
    bid_px: number
    ask_px: number
    bid_sz: number
    ask_sz: number
  } | null
  vol_realized: { w60s: number } | null
  microstructure_signal_v1: {
    schema_version: string
    symbol: string
    horizon: string
    direction_probabilities: { up: number; flat: number; down: number }
    uncertainty_band: string
    expected_spread_impact_bps: number
    expected_slippage_bps: number
    feature_quality_status: string
    artifact: {
      model_id: string
      feature_schema_version: string
      training_run_id: string
    }
  } | null
  version: number | null
}

const frameAvro = (
  payload: Uint8Array,
  schemaId: number = taSignalSchemaId,
  magicByte: number = taSignalWireMagicByte,
): Uint8Array => {
  const out = new Uint8Array(5 + payload.byteLength)
  out[0] = magicByte
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint32(1, schemaId, false)
  out.set(payload, 5)
  return out
}

const encodeSignal = (
  record: RawSignalFixture,
  options?: {
    readonly schemaId?: number
    readonly magicByte?: number
    readonly type?: AvscTypeLike
  },
): Uint8Array => {
  const type = options?.type ?? canonicalType
  return frameAvro(type.toBuffer(record), options?.schemaId, options?.magicByte)
}

const basePt1sFixture = (overrides: Partial<RawSignalFixture> = {}): RawSignalFixture => ({
  ingest_ts: '2026-09-11T14:00:01.250Z',
  event_ts: '2026-09-11T14:00:01Z',
  symbol: 'AAPL',
  seq: 42n,
  is_final: true,
  source: 'ta',
  window: {
    size: 'PT1S',
    step: 'PT1S',
    start: '2026-09-11T14:00:00Z',
    end: '2026-09-11T14:00:01Z',
  },
  macd: { macd: 0.45, signal: 0.3, hist: 0.15 },
  ema: { ema12: 201.5, ema26: 201.05 },
  rsi14: 58.25,
  boll: { mid: 201.0, upper: 202.5, lower: 199.5 },
  vwap: { session: 200.75, w5m: 201.2 },
  imbalance: {
    spread: 0.02,
    bid_px: 201.49,
    ask_px: 201.51,
    bid_sz: 200,
    ask_sz: 150,
  },
  vol_realized: { w60s: 0.0012 },
  microstructure_signal_v1: {
    schema_version: 'microstructure_signal_v1',
    symbol: 'AAPL',
    horizon: 'PT1S',
    direction_probabilities: { up: 0.4, flat: 0.35, down: 0.25 },
    uncertainty_band: 'low',
    expected_spread_impact_bps: 1.2,
    expected_slippage_bps: 0.8,
    feature_quality_status: 'pass',
    artifact: {
      model_id: 'deeplob-bdlob-v1',
      feature_schema_version: 'microstructure_signal_v1',
      training_run_id: 'run-20260911-01',
    },
  },
  version: 2,
  ...overrides,
})

const basePt1mFixture = (overrides: Partial<RawSignalFixture> = {}): RawSignalFixture => ({
  ...basePt1sFixture(),
  ingest_ts: '2026-09-11T14:01:00.500Z',
  event_ts: '2026-09-11T14:00:00Z',
  window: {
    size: 'PT1M',
    step: 'PT1M',
    start: '2026-09-11T14:00:00Z',
    end: '2026-09-11T14:01:00Z',
  },
  microstructure_signal_v1: null,
  ...overrides,
})

const defaultObservedAtMs = Date.parse('2026-09-11T14:02:00.000Z')
const defaultOptions: DecodeTaSignalOptions = {
  observedAtMs: defaultObservedAtMs,
}

const expectFailureCode = (
  result: Result.Result<unknown, { readonly code: string; readonly message: string }>,
  expectedCode?: string,
) => {
  expect(Result.isFailure(result)).toBe(true)
  if (!Result.isFailure(result)) throw new Error('Expected decode failure')
  if (expectedCode !== undefined) expect(result.failure.code).toBe(expectedCode)
  return result.failure
}

const makeKafkaRecord = (value: Uint8Array, overrides: Partial<KafkaBinaryRecord> = {}): KafkaBinaryRecord => ({
  topic: taSignalsTopic,
  partition: 0,
  offset: '101',
  timestampMs: Date.parse('2026-09-11T14:00:01.000Z'),
  value,
  ...overrides,
})

describe('ta-signal schema contract', () => {
  test('constants match verified registry ID 9 v1 and live Flink v2 ta-source contract', () => {
    expect(taSignalsTopic).toBe('torghut.ta.signals.v1')
    expect(taSignalWireMagicByte).toBe(0)
    expect(taSignalSchemaId).toBe(9)
    expect(taSignalSchemaVersion).toBe(1)
    expect(taSignalSupportedEnvelopeVersion).toBe(2)
    expect(taSignalSupportedSource).toBe('ta')
  })

  test('embedded schema matches canonical dorvud ta-signals.avsc exactly and differs from drifted docs copy', () => {
    expect(taSignalAvroSchema as unknown).toEqual(canonicalSchemaRaw)
    const embeddedType = makeAvroType(taSignalAvroSchema)
    expect(embeddedType.equals(canonicalType)).toBe(true)
    expect(getTaSignalAvroSchemaFingerprintSha256()).toBe(canonicalType.fingerprint('SHA-256').toString('hex'))

    expect(embeddedType.equals(docsType)).toBe(false)
    expect(getTaSignalAvroSchemaFingerprintSha256()).not.toBe(docsType.fingerprint('SHA-256').toString('hex'))
  })
})

describe('decodeTaSignalBytes valid frames', () => {
  test('decodes a full PT1S signal (event = end) into normalized canonical evidence', () => {
    const fixture = basePt1sFixture({
      ingest_ts: '2026-09-11T14:00:01.25Z',
      event_ts: '2026-09-11T14:00:01Z',
      seq: 9007199254740993n,
      macd: { macd: 1.0, signal: 1.0, hist: -0 },
      vol_realized: { w60s: -0 },
    })
    const raw = encodeSignal(fixture)
    const decoded: DecodedTaSignal = Result.getOrThrow(decodeTaSignalBytes(raw, defaultOptions))

    expect(decoded).toEqual({
      schemaId: 9,
      schemaVersion: 1,
      envelopeVersion: 2,
      source: 'ta',
      isFinal: true,
      symbol: 'AAPL',
      seq: '9007199254740993',
      eventAt: '2026-09-11T14:00:01.000000000Z',
      eventAtMs: Date.parse('2026-09-11T14:00:01.000Z'),
      ingestedAt: '2026-09-11T14:00:01.250000000Z',
      ingestedAtMs: Date.parse('2026-09-11T14:00:01.250Z'),
      session: 'regular',
      sessionDate: '2026-09-11',
      window: {
        size: TaSignalWindowSize.PT1S,
        step: TaSignalWindowSize.PT1S,
        startAt: '2026-09-11T14:00:00.000000000Z',
        startAtMs: Date.parse('2026-09-11T14:00:00.000Z'),
        endAt: '2026-09-11T14:00:01.000000000Z',
        endAtMs: Date.parse('2026-09-11T14:00:01.000Z'),
      },
      macd: { macd: 1.0, signal: 1.0, hist: 0 },
      ema: { ema12: 201.5, ema26: 201.05 },
      rsi14: 58.25,
      boll: { mid: 201.0, upper: 202.5, lower: 199.5 },
      vwap: { session: 200.75, w5m: 201.2 },
      imbalance: {
        spread: 0.02,
        bidPx: 201.49,
        askPx: 201.51,
        bidSz: 200,
        askSz: 150,
      },
      volRealized: { w60s: 0 },
      microstructureSignalV1: {
        schemaVersion: 'microstructure_signal_v1',
        symbol: 'AAPL',
        horizon: 'PT1S',
        directionProbabilities: { up: 0.4, flat: 0.35, down: 0.25 },
        uncertaintyBand: 'low',
        expectedSpreadImpactBps: 1.2,
        expectedSlippageBps: 0.8,
        featureQualityStatus: 'pass',
        artifact: {
          modelId: 'deeplob-bdlob-v1',
          featureSchemaVersion: 'microstructure_signal_v1',
          trainingRunId: 'run-20260911-01',
        },
      },
    })
    expect(Object.is(decoded.macd?.hist, 0)).toBe(true)
    expect(Object.is(decoded.volRealized?.w60s, 0)).toBe(true)
    // Decoded objects must be plain values without avsc prototype methods.
    expect(Object.getPrototypeOf(decoded.macd)).toBe(Object.prototype)
    expect(Object.getPrototypeOf(decoded.microstructureSignalV1?.artifact)).toBe(Object.prototype)
  })

  test('decodes a PT1M signal (event = start) with all optional indicators null without inventing values', () => {
    const fixture = basePt1mFixture({
      macd: null,
      ema: null,
      rsi14: null,
      boll: null,
      vwap: null,
      imbalance: null,
      vol_realized: null,
      microstructure_signal_v1: null,
    })
    const decoded = Result.getOrThrow(decodeTaSignalBytes(encodeSignal(fixture), defaultOptions))
    expect(decoded.window.size).toBe(TaSignalWindowSize.PT1M)
    expect(decoded.eventAt).toBe(decoded.window.startAt)
    expect(decoded.window.endAtMs - decoded.window.startAtMs).toBe(60_000)
    expect(decoded.macd).toBeNull()
    expect(decoded.ema).toBeNull()
    expect(decoded.rsi14).toBeNull()
    expect(decoded.boll).toBeNull()
    expect(decoded.vwap).toBeNull()
    expect(decoded.imbalance).toBeNull()
    expect(decoded.volRealized).toBeNull()
    expect(decoded.microstructureSignalV1).toBeNull()
  })

  test('decodes a sliced Uint8Array with non-zero byteOffset and preserves one-sided IEX quote withdrawal', () => {
    const fixture = basePt1sFixture({
      imbalance: {
        spread: 201.51,
        bid_px: 0,
        bid_sz: 0,
        ask_px: 201.51,
        ask_sz: 100,
      },
      vwap: { session: 201.51, w5m: null },
      rsi14: 0,
    })
    const frame = encodeSignal(fixture)
    const padded = new Uint8Array(frame.byteLength + 11)
    padded.fill(0xaa)
    padded.set(frame, 7)
    const slice = padded.subarray(7, 7 + frame.byteLength)

    const decoded = Result.getOrThrow(
      decodeTaSignalBytes(slice, {
        ...defaultOptions,
        allowedSymbols: ['AAPL', 'SPY'],
      }),
    )
    expect(decoded.imbalance).toEqual({
      spread: 201.51,
      bidPx: 0,
      askPx: 201.51,
      bidSz: 0,
      askSz: 100,
    })
    expect(decoded.vwap).toEqual({ session: 201.51, w5m: null })
    expect(decoded.rsi14).toBe(0)
  })

  test.each([
    ['pre', '2026-09-11T12:00:00Z', '2026-09-11T12:01:00Z', '2026-09-11T12:01:01Z'],
    ['regular', '2026-09-11T13:30:00Z', '2026-09-11T13:31:00Z', '2026-09-11T13:31:01Z'],
    ['post', '2026-09-11T20:00:00Z', '2026-09-11T20:01:00Z', '2026-09-11T20:01:01Z'],
  ] as const)('accepts %s IEX session windows', (expectedSession, start, end, ingest) => {
    const raw = encodeSignal(
      basePt1mFixture({
        event_ts: start,
        ingest_ts: ingest,
        window: { size: 'PT1M', step: 'PT1M', start, end },
      }),
    )
    const decoded = Result.getOrThrow(decodeTaSignalBytes(raw, { observedAtMs: Date.parse('2026-09-11T22:00:00Z') }))
    expect(decoded.session).toBe(expectedSession)
    expect(decoded.sessionDate).toBe('2026-09-11')
  })

  test('decodeTaSignalKafkaRecord verifies Kafka coordinates, contentHash, and Flink event-time timestampMs for PT1M', () => {
    const raw = encodeSignal(basePt1mFixture())
    // Flink SignalSerializationSchema writes event_ts (window.start = 14:00:00Z), 60s before ingest_ts (14:01:00.500Z).
    const kafkaTimestampMs = Date.parse('2026-09-11T14:00:00.000Z')
    const decoded = Result.getOrThrow(
      decodeTaSignalKafkaRecord(makeKafkaRecord(raw, { timestampMs: kafkaTimestampMs }), defaultOptions),
    )
    expect(decoded.topic).toBe(taSignalsTopic)
    expect(decoded.partition).toBe(0)
    expect(decoded.offset).toBe('101')
    expect(decoded.timestampMs).toBe(kafkaTimestampMs)
    expect(decoded.contentHash).toBe(createHash('sha256').update(raw).digest('hex'))
    expect(decoded.signal.window.size).toBe(TaSignalWindowSize.PT1M)
  })
})

describe('decodeTaSignalBytes rejections', () => {
  test('rejects invalid framing, magic byte, schema ID, truncation, trailing bytes, and drifted schema payloads', () => {
    const valid = encodeSignal(basePt1sFixture())
    expectFailureCode(decodeTaSignalBytes(new Uint8Array(), defaultOptions), 'framing')
    expectFailureCode(decodeTaSignalBytes(new Uint8Array([0, 0, 0, 0, 9]), defaultOptions), 'framing')
    expectFailureCode(decodeTaSignalBytes(encodeSignal(basePt1sFixture(), { magicByte: 1 }), defaultOptions), 'framing')
    expectFailureCode(decodeTaSignalBytes(new TextEncoder().encode('{"symbol":"AAPL"}'), defaultOptions), 'framing')
    expectFailureCode(decodeTaSignalBytes(encodeSignal(basePt1sFixture(), { schemaId: 0 }), defaultOptions), 'framing')
    expectFailureCode(decodeTaSignalBytes(encodeSignal(basePt1sFixture(), { schemaId: 8 }), defaultOptions), 'framing')
    expectFailureCode(decodeTaSignalBytes(encodeSignal(basePt1sFixture(), { schemaId: 10 }), defaultOptions), 'framing')
    expectFailureCode(decodeTaSignalBytes(valid.subarray(0, valid.byteLength - 1), defaultOptions), 'avro')
    const withTrailing = new Uint8Array(valid.byteLength + 1)
    withTrailing.set(valid, 0)
    withTrailing[valid.byteLength] = 0x00
    expectFailureCode(decodeTaSignalBytes(withTrailing, defaultOptions), 'avro')
    // Docs schema inserts two extra nullable fields before is_final/source, shifting wire layout.
    const docsFramed = encodeSignal(
      {
        ...basePt1sFixture(),
        feature_schema_version: 'v2',
        signal_quality_flag: 'ok',
      } as RawSignalFixture,
      { type: docsType },
    )
    expect(Result.isFailure(decodeTaSignalBytes(docsFramed, defaultOptions))).toBe(true)
  })

  test.each([null, 1, 3, -2])('rejects unsupported envelope version %s', (version) => {
    const raw = encodeSignal(basePt1sFixture({ version }))
    expectFailureCode(decodeTaSignalBytes(raw, defaultOptions), 'version')
  })

  test.each([null, false])('rejects non-final is_final=%s', (isFinal) => {
    const raw = encodeSignal(basePt1sFixture({ is_final: isFinal }))
    expectFailureCode(decodeTaSignalBytes(raw, defaultOptions), 'finality')
  })

  test.each([null, '', 'ws', 'rest', 'rest_latest', 'synthetic', 'TA'])('rejects unsupported source=%s', (source) => {
    const raw = encodeSignal(basePt1sFixture({ source }))
    expectFailureCode(decodeTaSignalBytes(raw, defaultOptions), 'source')
  })

  test.each(['BTC/USD', 'BTCUSD', 'ETH/USD', 'ta', 'bad_sym', ''])(
    'rejects non-equity or malformed symbol=%s',
    (symbol) => {
      const raw = encodeSignal(basePt1sFixture({ symbol }))
      expectFailureCode(decodeTaSignalBytes(raw, defaultOptions), 'symbol')
    },
  )

  test('rejects symbols outside allowedSymbols and negative seq', () => {
    const raw = encodeSignal(basePt1sFixture({ symbol: 'MSFT' }))
    expectFailureCode(decodeTaSignalBytes(raw, { ...defaultOptions, allowedSymbols: ['AAPL', 'SPY'] }), 'symbol')
    expectFailureCode(decodeTaSignalBytes(encodeSignal(basePt1sFixture({ seq: -1n })), defaultOptions), 'seq')
  })

  test('rejects missing, unsupported, misaligned, wrong-anchor, and out-of-session windows', () => {
    const cases: readonly RawSignalFixture[] = [
      basePt1sFixture({ window: null }),
      basePt1sFixture({
        window: { size: 'PT5S', step: 'PT5S', start: '2026-09-11T14:00:00Z', end: '2026-09-11T14:00:05Z' },
      }),
      basePt1sFixture({
        window: { size: 'PT1S', step: 'PT1M', start: '2026-09-11T14:00:00Z', end: '2026-09-11T14:00:01Z' },
      }),
      basePt1sFixture({
        window: { size: 'PT1S', step: null, start: '2026-09-11T14:00:00Z', end: '2026-09-11T14:00:01Z' },
      }),
      basePt1sFixture({ window: { size: 'PT1S', step: 'PT1S', start: null, end: '2026-09-11T14:00:01Z' } }),
      basePt1sFixture({ window: { size: 'PT1S', step: 'PT1S', start: '2026-09-11T14:00:00Z', end: null } }),
      // Wrong duration
      basePt1sFixture({
        window: { size: 'PT1S', step: 'PT1S', start: '2026-09-11T13:59:59Z', end: '2026-09-11T14:00:01Z' },
      }),
      // Non-second-aligned PT1S
      basePt1sFixture({
        event_ts: '2026-09-11T14:00:01.500Z',
        window: { size: 'PT1S', step: 'PT1S', start: '2026-09-11T14:00:00.500Z', end: '2026-09-11T14:00:01.500Z' },
      }),
      // PT1S wrong anchor (event = start)
      basePt1sFixture({ event_ts: '2026-09-11T14:00:00Z' }),
      // PT1M wrong anchor (event = end)
      basePt1mFixture({ event_ts: '2026-09-11T14:01:00Z' }),
      // Non-minute-aligned PT1M
      basePt1mFixture({
        event_ts: '2026-09-11T14:00:30Z',
        window: { size: 'PT1M', step: 'PT1M', start: '2026-09-11T14:00:30Z', end: '2026-09-11T14:01:30Z' },
      }),
      // Outside IEX hours (07:59 ET = 11:59Z in EDT)
      basePt1mFixture({
        event_ts: '2026-09-11T11:59:00Z',
        ingest_ts: '2026-09-11T12:00:01Z',
        window: { size: 'PT1M', step: 'PT1M', start: '2026-09-11T11:59:00Z', end: '2026-09-11T12:00:00Z' },
      }),
      // Outside IEX hours (17:00 ET = 21:00Z in EDT)
      basePt1sFixture({
        event_ts: '2026-09-11T21:00:01Z',
        ingest_ts: '2026-09-11T21:00:02Z',
        window: { size: 'PT1S', step: 'PT1S', start: '2026-09-11T21:00:00Z', end: '2026-09-11T21:00:01Z' },
      }),
    ]
    for (const fixture of cases) {
      expectFailureCode(
        decodeTaSignalBytes(encodeSignal(fixture), { observedAtMs: Date.parse('2026-09-11T22:00:00Z') }),
        'window',
      )
    }
  })

  test('enforces causal ingestion and nonfuture signal bounds with configurable skew', () => {
    // Ingested before window close beyond 5s skew.
    expectFailureCode(
      decodeTaSignalBytes(encodeSignal(basePt1mFixture({ ingest_ts: '2026-09-11T14:00:54.999Z' })), defaultOptions),
      'causality',
    )
    // Future ingest_ts beyond 5s skew relative to observedAtMs.
    const observedAtMs = Date.parse('2026-09-11T14:00:01.000Z')
    expectFailureCode(
      decodeTaSignalBytes(encodeSignal(basePt1sFixture({ ingest_ts: '2026-09-11T14:00:06.001Z' })), { observedAtMs }),
      'causality',
    )
    // Zero skew rejects 1ms early ingest and 1ms future window.
    expectFailureCode(
      decodeTaSignalBytes(encodeSignal(basePt1sFixture({ ingest_ts: '2026-09-11T14:00:00.999Z' })), {
        observedAtMs: Date.parse('2026-09-11T14:00:05.000Z'),
        clockSkewAllowanceMs: 0,
      }),
      'causality',
    )
    expectFailureCode(
      decodeTaSignalBytes(encodeSignal(basePt1sFixture({ ingest_ts: '2026-09-11T14:00:01.000Z' })), {
        observedAtMs: Date.parse('2026-09-11T14:00:00.999Z'),
        clockSkewAllowanceMs: 0,
      }),
      'causality',
    )
    // Future PT1M window end beyond skew even though event_ts (start) is earlier than observedAtMs.
    expectFailureCode(
      decodeTaSignalBytes(encodeSignal(basePt1mFixture({ ingest_ts: '2026-09-11T14:00:59.000Z' })), {
        observedAtMs: Date.parse('2026-09-11T14:00:54.000Z'),
      }),
      'causality',
    )
    // Invalid observedAtMs option fails closed.
    expectFailureCode(decodeTaSignalBytes(encodeSignal(basePt1sFixture()), { observedAtMs: Number.NaN }), 'causality')
  })

  test('rejects non-finite and domain-violating numeric indicator values', () => {
    const baseMicro = basePt1sFixture().microstructure_signal_v1!
    const cases: readonly RawSignalFixture[] = [
      basePt1sFixture({ rsi14: Number.NaN }),
      basePt1sFixture({ rsi14: Number.POSITIVE_INFINITY }),
      basePt1sFixture({ rsi14: -0.01 }),
      basePt1sFixture({ rsi14: 100.01 }),
      basePt1sFixture({ macd: { macd: Number.NEGATIVE_INFINITY, signal: 0, hist: 0 } }),
      basePt1sFixture({ macd: { macd: 1.0, signal: 0.5, hist: 0.9 } }),
      basePt1sFixture({ ema: { ema12: 0, ema26: 100 } }),
      basePt1sFixture({ ema: { ema12: 100, ema26: Number.NaN } }),
      basePt1sFixture({ boll: { mid: 0, upper: 1, lower: -1 } }),
      basePt1sFixture({ boll: { mid: 100, upper: 99, lower: 98 } }),
      basePt1sFixture({ boll: { mid: 100, upper: 101, lower: 100.5 } }),
      basePt1sFixture({ vwap: { session: 0, w5m: null } }),
      basePt1sFixture({ vwap: { session: 100, w5m: -1 } }),
      basePt1sFixture({ vol_realized: { w60s: -0.0001 } }),
      basePt1sFixture({ vol_realized: { w60s: Number.POSITIVE_INFINITY } }),
      // Crossed quote imbalance
      basePt1sFixture({ imbalance: { spread: -0.02, bid_px: 201.51, ask_px: 201.49, bid_sz: 10, ask_sz: 10 } }),
      // Zero price with positive size
      basePt1sFixture({ imbalance: { spread: 201.51, bid_px: 0, ask_px: 201.51, bid_sz: 10, ask_sz: 10 } }),
      // Spread mismatch
      basePt1sFixture({ imbalance: { spread: 0.5, bid_px: 201.49, ask_px: 201.51, bid_sz: 10, ask_sz: 10 } }),
      // Microstructure symbol mismatch
      basePt1sFixture({ microstructure_signal_v1: { ...baseMicro, symbol: 'MSFT' } }),
      // Microstructure probabilities out of range / wrong sum
      basePt1sFixture({
        microstructure_signal_v1: { ...baseMicro, direction_probabilities: { up: 0.5, flat: 0.5, down: 0.5 } },
      }),
      basePt1sFixture({
        microstructure_signal_v1: { ...baseMicro, direction_probabilities: { up: -0.1, flat: 0.6, down: 0.5 } },
      }),
      // Empty metadata
      basePt1sFixture({ microstructure_signal_v1: { ...baseMicro, uncertainty_band: ' ' } }),
      basePt1sFixture({
        microstructure_signal_v1: { ...baseMicro, artifact: { ...baseMicro.artifact, model_id: '' } },
      }),
    ]
    for (const fixture of cases) {
      expectFailureCode(decodeTaSignalBytes(encodeSignal(fixture), defaultOptions), 'numeric')
    }
  })

  test('decodeTaSignalKafkaRecord rejects invalid topic, partition, offset, and future timestampMs', () => {
    const valid = encodeSignal(basePt1sFixture())
    expectFailureCode(
      decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { topic: 'other.topic' }), defaultOptions),
      'transport',
    )
    expectFailureCode(decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { partition: -1 }), defaultOptions), 'transport')
    expectFailureCode(
      decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { partition: 2_147_483_648 }), defaultOptions),
      'transport',
    )
    expectFailureCode(decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { offset: '01' }), defaultOptions), 'transport')
    expectFailureCode(
      decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { offset: '9223372036854775808' }), defaultOptions),
      'transport',
    )
    expectFailureCode(
      decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { timestampMs: defaultObservedAtMs + 5_001 }), defaultOptions),
      'transport',
    )
  })
})

describe('Node production bundle compatibility', () => {
  test('bundled ta-signal decoder loads avsc from copy-runtime-dependencies closure under Node', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bayn-ta-signal-node-'))
    try {
      const baynDir = resolve(import.meta.dir, '../../..')
      const entry = join(tempDir, 'probe.ts')
      const outDir = join(tempDir, 'dist')
      writeFileSync(
        entry,
        `import assert from 'node:assert/strict'
import { Result } from ${JSON.stringify(fileURLToPath(import.meta.resolve('effect')))}
import { decodeTaSignalBytes } from ${JSON.stringify(join(import.meta.dir, 'ta-signal.ts'))}
const [pt1sHex, pt1mHex, badHex, observedAtMsRaw] = process.argv.slice(2)
const observedAtMs = Number(observedAtMsRaw)
const pt1s = Result.getOrThrow(decodeTaSignalBytes(Uint8Array.from(Buffer.from(pt1sHex, 'hex')), { observedAtMs }))
assert.equal(pt1s.window.size, 'PT1S')
assert.equal(pt1s.seq, '9007199254740993')
const pt1m = Result.getOrThrow(decodeTaSignalBytes(Uint8Array.from(Buffer.from(pt1mHex, 'hex')), { observedAtMs }))
assert.equal(pt1m.window.size, 'PT1M')
assert.equal(pt1m.eventAt, pt1m.window.startAt)
assert.equal(Result.isFailure(decodeTaSignalBytes(Uint8Array.from(Buffer.from(badHex, 'hex')), { observedAtMs })), true)
console.log('node-ta-signal-ok')
`,
      )
      const built = await Bun.build({
        entrypoints: [entry],
        target: 'node',
        outdir: outDir,
        external: ['tigerbeetle-node', '@platformatic/kafka'],
      })
      expect(built.success).toBe(true)

      const copyDeps = Bun.spawnSync(
        ['node', join(baynDir, 'scripts/copy-runtime-dependencies.mjs'), baynDir, tempDir],
        {
          stderr: 'pipe',
        },
      )
      expect(copyDeps.exitCode, copyDeps.stderr.toString()).toBe(0)

      const pt1sHex = Buffer.from(encodeSignal(basePt1sFixture({ seq: 9007199254740993n }))).toString('hex')
      const pt1mHex = Buffer.from(encodeSignal(basePt1mFixture())).toString('hex')
      const badHex = Buffer.from(encodeSignal(basePt1sFixture(), { schemaId: 8 })).toString('hex')

      const run = Bun.spawnSync(
        ['node', join(outDir, 'probe.js'), pt1sHex, pt1mHex, badHex, String(defaultObservedAtMs)],
        {
          cwd: tempDir,
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      expect({ exit: run.exitCode, stderr: run.stderr.toString() }).toEqual({ exit: 0, stderr: '' })
      expect(run.stdout.toString()).toContain('node-ta-signal-ok')
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }, 30_000)
})
