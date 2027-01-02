import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Result } from 'effect'

import type { MarketFeatureFailure } from '../features/contract'
import {
  decodeTaSignal,
  decodeTaSignalForUniverse,
  decodeTaSignalKafkaRecord,
  getTaSignalAvroSchemaFingerprintSha256,
  taSignalAvroSchema,
  taSignalMaxPayloadBytes,
  taSignalRecovered1mSource,
  taSignalSchemaId,
  taSignalSchemaVersion,
  taSignalSupportedEnvelopeVersion,
  taSignalSupportedSource,
  taSignalsTopic,
  taSignalWireMagicByte,
  type DecodeTaSignalOptions,
  type KafkaBinaryRecord,
  type TaSignal,
} from './ta-signal'

interface AvscTypeLike {
  toBuffer(value: unknown): Buffer
  fromBuffer(buf: Buffer): RawSignalFixture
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
): Buffer => {
  const out = Buffer.allocUnsafe(5 + payload.byteLength)
  out.writeUInt8(magicByte, 0)
  out.writeUInt32BE(schemaId, 1)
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
): Buffer => {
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

const expectFailureReason = (
  result: Result.Result<unknown, MarketFeatureFailure>,
  expectedReason?: MarketFeatureFailure['reason'],
) => {
  expect(Result.isFailure(result)).toBe(true)
  if (!Result.isFailure(result)) throw new Error('Expected decode failure')
  expect(result.failure._tag).toBe('MarketFeatureFailure')
  if (expectedReason !== undefined) expect(result.failure.reason).toBe(expectedReason)
  return result.failure
}

const makeKafkaRecord = (
  value: Buffer | Uint8Array,
  overrides: Partial<KafkaBinaryRecord> = {},
): KafkaBinaryRecord => ({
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
    expect(taSignalRecovered1mSource).toBe('rest')
  })

  test('embedded schema matches canonical dorvud ta-signals.avsc exactly and differs from drifted docs copy', () => {
    expect(Object.isFrozen(taSignalAvroSchema)).toBe(true)
    expect(Object.isFrozen(taSignalAvroSchema['fields'])).toBe(true)
    expect(taSignalAvroSchema as unknown).toEqual(canonicalSchemaRaw)
    const embeddedType = makeAvroType(taSignalAvroSchema)
    expect(embeddedType.equals(canonicalType)).toBe(true)
    expect(getTaSignalAvroSchemaFingerprintSha256()).toBe(canonicalType.fingerprint('SHA-256').toString('hex'))

    expect(embeddedType.equals(docsType)).toBe(false)
    expect(getTaSignalAvroSchemaFingerprintSha256()).not.toBe(docsType.fingerprint('SHA-256').toString('hex'))
  })
})

describe('decodeTaSignal valid frames', () => {
  test('decodes a full PT1S signal (event = end) with single-arg Buffer contract into camelCase TaSignal', () => {
    const fixture = basePt1sFixture({
      ingest_ts: '2026-09-11T14:00:01.25Z',
      event_ts: '2026-09-11T14:00:01Z',
      seq: 9007199254740993n,
      macd: { macd: 1.0, signal: 1.0, hist: -0 },
      vol_realized: { w60s: -0 },
    })
    const raw: Buffer = encodeSignal(fixture)
    const decoded: TaSignal = Result.getOrThrow(decodeTaSignal(raw))

    expect(decoded).toEqual({
      schemaId: 9,
      schemaVersion: 1,
      version: 2,
      isFinal: true,
      source: 'ta',
      symbol: 'AAPL',
      seq: '9007199254740993',
      eventTs: '2026-09-11T14:00:01.000000000Z',
      ingestTs: '2026-09-11T14:00:01.250000000Z',
      eventTsMs: Date.parse('2026-09-11T14:00:01.000Z'),
      ingestTsMs: Date.parse('2026-09-11T14:00:01.250Z'),
      session: 'regular',
      sessionDate: '2026-09-11',
      window: {
        size: 'PT1S',
        step: 'PT1S',
        start: '2026-09-11T14:00:00.000000000Z',
        end: '2026-09-11T14:00:01.000000000Z',
        startMs: Date.parse('2026-09-11T14:00:00.000Z'),
        endMs: Date.parse('2026-09-11T14:00:01.000Z'),
      },
      ema: { ema12: 201.5, ema26: 201.05 },
      macd: { macd: 1.0, signal: 1.0, hist: 0 },
      rsi14: 58.25,
      boll: { mid: 201.0, upper: 202.5, lower: 199.5 },
      vwap: { session: 200.75, w5m: 201.2 },
      volRealized: { w60s: 0 },
      imbalance: {
        spread: 0.02,
        bidPx: 201.49,
        askPx: 201.51,
        bidSz: 200,
        askSz: 150,
      },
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
    const decoded = Result.getOrThrow(decodeTaSignal(encodeSignal(fixture), defaultOptions))
    expect(decoded.window.size).toBe('PT1M')
    expect(decoded.eventTs).toBe(decoded.window.start)
    expect(decoded.window.endMs - decoded.window.startMs).toBe(60_000)
    expect(decoded.macd).toBeNull()
    expect(decoded.ema).toBeNull()
    expect(decoded.rsi14).toBeNull()
    expect(decoded.boll).toBeNull()
    expect(decoded.vwap).toBeNull()
    expect(decoded.imbalance).toBeNull()
    expect(decoded.volRealized).toBeNull()
    expect(decoded.microstructureSignalV1).toBeNull()
  })

  test('decodes verified REST-recovered PT1M TA signals while preserving all envelope, window, and indicator checks', () => {
    const raw = encodeSignal(basePt1mFixture({ source: 'rest' }))
    const decoded = Result.getOrThrow(decodeTaSignal(raw, defaultOptions))
    expect(decoded.source).toBe('rest')
    expect(decoded.window.size).toBe('PT1M')
    expect(decoded.eventTs).toBe(decoded.window.start)
    expect(decoded.symbol).toBe('AAPL')

    // REST-recovered PT1M must still enforce finality, window alignment, and indicator bounds.
    expectFailureReason(decodeTaSignal(encodeSignal(basePt1mFixture({ source: 'rest', is_final: false }))), 'identity')
    expectFailureReason(
      decodeTaSignal(encodeSignal(basePt1mFixture({ source: 'rest', event_ts: '2026-09-11T14:01:00Z' }))),
      'window',
    )
    expectFailureReason(decodeTaSignal(encodeSignal(basePt1mFixture({ source: 'rest', rsi14: 101 }))), 'input')
    expectFailureReason(decodeTaSignal(encodeSignal(basePt1mFixture({ source: 'ws' }))), 'identity')
  })

  test('decodeTaSignalForUniverse ignores non-Bayn symbols cleanly while rejecting corrupt framing and invalid Bayn records', () => {
    const allowedSymbols = ['AAPL', 'SPY'] as const
    const nonEquity = encodeSignal(basePt1mFixture({ symbol: 'BTC/USD', source: 'rest' }))
    const dottedForeign = encodeSignal(basePt1sFixture({ symbol: 'BRK.B', source: 'ws' }))
    const foreignBadEnvelope = encodeSignal(
      basePt1sFixture({ symbol: 'TSLA', source: 'rest', is_final: false, version: 1 }),
    )
    for (const [frame, expectedSymbol] of [
      [nonEquity, 'BTC/USD'],
      [dottedForeign, 'BRK.B'],
      [foreignBadEnvelope, 'TSLA'],
    ] as const) {
      const outcome = Result.getOrThrow(
        decodeTaSignalForUniverse(frame, { observedAtMs: defaultObservedAtMs, allowedSymbols }),
      )
      expect(outcome).toEqual({ kind: 'ignored', symbol: expectedSymbol })
    }

    const acceptedRestPt1m = Result.getOrThrow(
      decodeTaSignalForUniverse(encodeSignal(basePt1mFixture({ symbol: 'AAPL', source: 'rest' })), {
        observedAtMs: defaultObservedAtMs,
        allowedSymbols,
      }),
    )
    expect(acceptedRestPt1m.kind).toBe('accepted')
    if (acceptedRestPt1m.kind === 'accepted') {
      expect(acceptedRestPt1m.signal.source).toBe('rest')
    }

    // Bayn symbol with invalid PT1S source='rest' or empty symbol or corrupt wire framing still fails closed.
    expectFailureReason(
      decodeTaSignalForUniverse(encodeSignal(basePt1sFixture({ symbol: 'AAPL', source: 'rest' })), {
        observedAtMs: defaultObservedAtMs,
        allowedSymbols,
      }),
      'identity',
    )
    expectFailureReason(
      decodeTaSignalForUniverse(encodeSignal(basePt1sFixture({ symbol: '' })), {
        observedAtMs: defaultObservedAtMs,
        allowedSymbols,
      }),
      'identity',
    )
    expectFailureReason(
      decodeTaSignalForUniverse(Buffer.from([0, 0, 0, 0, 9, 0xff]), {
        observedAtMs: defaultObservedAtMs,
        allowedSymbols,
      }),
      'schema',
    )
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
      decodeTaSignal(slice, {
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
    const decoded = Result.getOrThrow(decodeTaSignal(raw, { observedAtMs: Date.parse('2026-09-11T22:00:00Z') }))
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
    expect(decoded.signal.window.size).toBe('PT1M')
  })
})

describe('decodeTaSignal rejections', () => {
  test('rejects invalid framing, magic byte, schema ID, truncation, trailing bytes, and drifted schema payloads', () => {
    const valid = encodeSignal(basePt1sFixture())
    expectFailureReason(decodeTaSignal(Buffer.alloc(0)), 'schema')
    expectFailureReason(decodeTaSignal(Buffer.from([0, 0, 0, 0, 9])), 'schema')
    expectFailureReason(decodeTaSignal(encodeSignal(basePt1sFixture(), { magicByte: 1 })), 'schema')
    expectFailureReason(decodeTaSignal(Buffer.from('{"symbol":"AAPL"}')), 'schema')
    expectFailureReason(decodeTaSignal(encodeSignal(basePt1sFixture(), { schemaId: 0 })), 'schema')
    expectFailureReason(decodeTaSignal(encodeSignal(basePt1sFixture(), { schemaId: 8 })), 'schema')
    expectFailureReason(decodeTaSignal(encodeSignal(basePt1sFixture(), { schemaId: 10 })), 'schema')
    expectFailureReason(decodeTaSignal(valid.subarray(0, valid.byteLength - 1)), 'schema')
    const withTrailing = Buffer.allocUnsafe(valid.byteLength + 1)
    valid.copy(withTrailing, 0)
    withTrailing[valid.byteLength] = 0x00
    expectFailureReason(decodeTaSignal(withTrailing), 'schema')
    // Docs schema inserts two extra nullable fields before is_final/source, shifting wire layout.
    const docsFramed = encodeSignal(
      {
        ...basePt1sFixture(),
        feature_schema_version: 'v2',
        signal_quality_flag: 'ok',
      } as RawSignalFixture,
      { type: docsType },
    )
    expect(Result.isFailure(decodeTaSignal(docsFramed, defaultOptions))).toBe(true)
  })

  test.each([null, 1, 3, -2])('rejects unsupported envelope version %j', (version) => {
    const raw = encodeSignal(basePt1sFixture({ version }))
    expectFailureReason(decodeTaSignal(raw), 'identity')
  })

  test.each([null, false])('rejects non-final is_final=%j', (isFinal) => {
    const raw = encodeSignal(basePt1sFixture({ is_final: isFinal }))
    expectFailureReason(decodeTaSignal(raw), 'identity')
  })

  test.each([null, '', 'ws', 'rest', 'rest_latest', 'synthetic', 'TA'])('rejects unsupported source=%j', (source) => {
    const raw = encodeSignal(basePt1sFixture({ source }))
    expectFailureReason(decodeTaSignal(raw), 'identity')
  })

  test.each(['BTC/USD', 'BTCUSD', 'ETH/USD', 'ta', 'bad_sym', ''])(
    'rejects non-equity or malformed symbol=%j',
    (symbol) => {
      const raw = encodeSignal(basePt1sFixture({ symbol }))
      expectFailureReason(decodeTaSignal(raw), 'identity')
    },
  )

  test('rejects symbols outside allowedSymbols and negative seq', () => {
    const raw = encodeSignal(basePt1sFixture({ symbol: 'MSFT' }))
    expectFailureReason(decodeTaSignal(raw, { allowedSymbols: ['AAPL', 'SPY'] }), 'identity')
    expectFailureReason(decodeTaSignal(encodeSignal(basePt1sFixture({ seq: -1n }))), 'input')
    expectFailureReason(decodeTaSignal(encodeSignal(basePt1sFixture({ seq: -9_223_372_036_854_775_808n }))), 'input')
  })

  test.each([
    [0n, '0'],
    [1n, '1'],
    [9_007_199_254_740_991n, '9007199254740991'],
    [9_007_199_254_740_993n, '9007199254740993'],
    [9_223_372_036_854_775_807n, '9223372036854775807'],
  ] as const)('preserves exact 64-bit seq boundary %s without precision loss', (seq, expected) => {
    const decoded = Result.getOrThrow(decodeTaSignal(encodeSignal(basePt1sFixture({ seq }))))
    expect(decoded.seq).toBe(expected)
  })

  test('does not mutate caller input buffer and rejects oversized payloads', () => {
    const frame = encodeSignal(basePt1sFixture())
    const snapshot = Uint8Array.from(frame)
    Result.getOrThrow(decodeTaSignal(frame))
    expect(Uint8Array.from(frame)).toEqual(snapshot)

    const oversized = Buffer.alloc(taSignalMaxPayloadBytes + 1)
    oversized.writeUInt8(taSignalWireMagicByte, 0)
    oversized.writeUInt32BE(taSignalSchemaId, 1)
    expectFailureReason(decodeTaSignal(oversized), 'schema')
  })

  test('rejects corrupted Avro wire primitives, varint overflows, UTF-8, booleans, unions, and truncation', () => {
    const encodeVarint = (unsigned: bigint): Buffer => {
      const out: number[] = []
      let value = unsigned
      while (value >= 0x80n) {
        out.push(Number((value & 0x7fn) | 0x80n))
        value >>= 7n
      }
      out.push(Number(value))
      return Buffer.from(out)
    }
    const encodeZigZag = (signed: bigint): Buffer => encodeVarint((signed << 1n) ^ (signed >> 63n))
    const encodeAvroStr = (value: string): Buffer => {
      const bytes = Buffer.from(value, 'utf8')
      return Buffer.concat([encodeZigZag(BigInt(bytes.byteLength)), bytes])
    }
    const prefix = Buffer.concat([
      encodeAvroStr('2026-09-11T14:00:01.250Z'),
      encodeAvroStr('2026-09-11T14:00:01Z'),
      encodeAvroStr('AAPL'),
    ])
    const minimalTail = Buffer.concat([
      Buffer.from([0x00]), // is_final = null
      Buffer.from([0x00]), // source = null
      Buffer.from([0x00]), // window = null
      Buffer.from([0x00]), // macd = null
      Buffer.from([0x00]), // ema = null
      Buffer.from([0x00]), // rsi14 = null
      Buffer.from([0x00]), // boll = null
      Buffer.from([0x00]), // vwap = null
      Buffer.from([0x00]), // imbalance = null
      Buffer.from([0x00]), // vol_realized = null
      Buffer.from([0x00]), // microstructure_signal_v1 = null
      Buffer.from([0x00, 0x04]), // version = branch 0 (int), value 2
    ])

    // 10-byte long varint with 10th byte 0x02 (overflows 64-bit signed int)
    const longOverflow = Buffer.concat([
      prefix,
      Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02]),
      minimalTail,
    ])
    // 11-byte long varint
    const longTooManyBytes = Buffer.concat([
      prefix,
      Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00]),
      minimalTail,
    ])
    // 5-byte int varint for version with 5th byte 0x10 (overflows 32-bit signed int)
    const intOverflow = Buffer.concat([
      prefix,
      encodeZigZag(1n),
      minimalTail.subarray(0, minimalTail.byteLength - 1),
      Buffer.from([0x80, 0x80, 0x80, 0x80, 0x10]),
    ])
    // Truncated varint
    const truncatedVarint = Buffer.concat([prefix, Buffer.from([0x80])])
    // Negative string length for ingest_ts
    const negativeStrLen = encodeZigZag(-1n)
    // String length exceeding remaining bytes
    const hugeStrLen = Buffer.concat([encodeZigZag(100n), Buffer.from('abc')])
    // Invalid UTF-8 bytes in ingest_ts
    const invalidUtf8 = Buffer.concat([encodeZigZag(2n), Buffer.from([0xff, 0xfe])])
    // Invalid boolean byte (0x02) for is_final (branch 1)
    const invalidBool = Buffer.concat([prefix, encodeZigZag(1n), Buffer.from([0x02, 0x02])])
    // Out-of-range union branch index (-1 and 2) for is_final
    const unionNeg = Buffer.concat([prefix, encodeZigZag(1n), encodeZigZag(-1n)])
    const unionOob = Buffer.concat([prefix, encodeZigZag(1n), encodeZigZag(2n)])
    // Truncated double for rsi14 (branch 1, only 4 bytes instead of 8)
    const truncatedDouble = Buffer.concat([
      prefix,
      encodeZigZag(1n),
      Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x01, 0x02, 0x03, 0x04]),
    ])

    for (const payload of [
      longOverflow,
      longTooManyBytes,
      intOverflow,
      truncatedVarint,
      negativeStrLen,
      hugeStrLen,
      invalidUtf8,
      invalidBool,
      unionNeg,
      unionOob,
      truncatedDouble,
    ]) {
      expectFailureReason(decodeTaSignal(frameAvro(payload)), 'schema')
    }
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
      basePt1sFixture({
        window: { size: 'PT1S', step: 'PT1S', start: null, end: '2026-09-11T14:00:01Z' },
      }),
      basePt1sFixture({
        window: { size: 'PT1S', step: 'PT1S', start: '2026-09-11T14:00:00Z', end: null },
      }),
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
      expectFailureReason(
        decodeTaSignal(encodeSignal(fixture), { observedAtMs: Date.parse('2026-09-11T22:00:00Z') }),
        'window',
      )
    }
  })

  test('enforces causal ingestion even without observedAtMs and nonfuture bounds when observedAtMs is supplied', () => {
    // Producer-side causality applies even in 1-arg mode.
    expectFailureReason(
      decodeTaSignal(encodeSignal(basePt1mFixture({ ingest_ts: '2026-09-11T14:00:54.999Z' }))),
      'window',
    )
    // Future ingest_ts beyond 5s skew relative to observedAtMs.
    const observedAtMs = Date.parse('2026-09-11T14:00:01.000Z')
    expectFailureReason(
      decodeTaSignal(encodeSignal(basePt1sFixture({ ingest_ts: '2026-09-11T14:00:06.001Z' })), { observedAtMs }),
      'window',
    )
    // Zero skew rejects 1ms early ingest and 1ms future window.
    expectFailureReason(
      decodeTaSignal(encodeSignal(basePt1sFixture({ ingest_ts: '2026-09-11T14:00:00.999Z' })), {
        observedAtMs: Date.parse('2026-09-11T14:00:05.000Z'),
        clockSkewAllowanceMs: 0,
      }),
      'window',
    )
    expectFailureReason(
      decodeTaSignal(encodeSignal(basePt1sFixture({ ingest_ts: '2026-09-11T14:00:01.000Z' })), {
        observedAtMs: Date.parse('2026-09-11T14:00:00.999Z'),
        clockSkewAllowanceMs: 0,
      }),
      'window',
    )
    // Future PT1M window end beyond skew even though event_ts (start) is earlier than observedAtMs.
    expectFailureReason(
      decodeTaSignal(encodeSignal(basePt1mFixture({ ingest_ts: '2026-09-11T14:00:59.000Z' })), {
        observedAtMs: Date.parse('2026-09-11T14:00:54.000Z'),
      }),
      'window',
    )
    // Invalid observedAtMs option fails closed.
    expectFailureReason(decodeTaSignal(encodeSignal(basePt1sFixture()), { observedAtMs: Number.NaN }), 'window')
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
      expectFailureReason(decodeTaSignal(encodeSignal(fixture)), 'input')
    }
  })

  test('decodeTaSignalKafkaRecord rejects invalid topic, partition, offset, and future timestampMs', () => {
    const valid = encodeSignal(basePt1sFixture())
    expectFailureReason(decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { topic: 'other.topic' })), 'input')
    expectFailureReason(decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { partition: -1 })), 'input')
    expectFailureReason(decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { partition: 2_147_483_648 })), 'input')
    expectFailureReason(decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { offset: '01' })), 'input')
    expectFailureReason(decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { offset: '9223372036854775808' })), 'input')
    expectFailureReason(
      decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { timestampMs: defaultObservedAtMs + 5_001 }), defaultOptions),
      'input',
    )
    expectFailureReason(decodeTaSignalKafkaRecord(makeKafkaRecord(valid, { timestampMs: -1 })), 'input')
  })
})

describe('avsc differential oracle and wire boundary parity', () => {
  const normZero = (n: number): number => (n === 0 ? 0 : n)

  test('matches avsc canonicalType.fromBuffer field-for-field across diverse valid fixtures including UTF-8 and BOM', () => {
    const baseMicro = basePt1sFixture().microstructure_signal_v1!
    const fixtures: readonly RawSignalFixture[] = [
      basePt1sFixture(),
      basePt1mFixture({
        macd: null,
        ema: null,
        rsi14: null,
        boll: null,
        vwap: null,
        imbalance: null,
        vol_realized: null,
        microstructure_signal_v1: null,
      }),
      basePt1sFixture({
        imbalance: { spread: 201.51, bid_px: 0, ask_px: 201.51, bid_sz: 0, ask_sz: 100 },
        vwap: { session: 201.51, w5m: null },
        rsi14: 0,
      }),
      basePt1sFixture({
        macd: { macd: -0, signal: -0, hist: -0 },
        vol_realized: { w60s: -0 },
        microstructure_signal_v1: {
          ...baseMicro,
          uncertainty_band: 'low-α-📈',
          expected_spread_impact_bps: -0,
          expected_slippage_bps: -0,
          artifact: {
            model_id: 'deeplob-v1-日本語',
            feature_schema_version: 'microstructure_signal_v1',
            training_run_id: 'run-€-2026',
          },
        },
      }),
      basePt1sFixture({ seq: 0n }),
      basePt1sFixture({ seq: 9_007_199_254_740_993n }),
      basePt1sFixture({ seq: 9_223_372_036_854_775_807n }),
    ]

    for (const fixture of fixtures) {
      const frame = encodeSignal(fixture)
      const oracle = canonicalType.fromBuffer(frame.subarray(5))
      const decoded = Result.getOrThrow(decodeTaSignal(frame, defaultOptions))

      expect(decoded.symbol).toBe(oracle.symbol)
      expect(decoded.seq).toBe(oracle.seq.toString())
      expect(oracle.is_final).toBe(decoded.isFinal)
      expect(oracle.source).toBe(decoded.source)
      expect(oracle.version).toBe(decoded.version)
      expect(oracle.window?.size).toBe(decoded.window.size)
      expect(oracle.window?.step).toBe(decoded.window.step)
      expect(decoded.rsi14).toBe(oracle.rsi14 === null ? null : normZero(oracle.rsi14))
      expect(decoded.ema).toEqual(
        oracle.ema === null ? null : { ema12: normZero(oracle.ema.ema12), ema26: normZero(oracle.ema.ema26) },
      )
      expect(decoded.macd).toEqual(
        oracle.macd === null
          ? null
          : {
              macd: normZero(oracle.macd.macd),
              signal: normZero(oracle.macd.signal),
              hist: normZero(oracle.macd.hist),
            },
      )
      expect(decoded.boll).toEqual(
        oracle.boll === null
          ? null
          : {
              mid: normZero(oracle.boll.mid),
              upper: normZero(oracle.boll.upper),
              lower: normZero(oracle.boll.lower),
            },
      )
      expect(decoded.vwap).toEqual(
        oracle.vwap === null
          ? null
          : {
              session: normZero(oracle.vwap.session),
              w5m: oracle.vwap.w5m === null ? null : normZero(oracle.vwap.w5m),
            },
      )
      expect(decoded.volRealized).toEqual(
        oracle.vol_realized === null ? null : { w60s: normZero(oracle.vol_realized.w60s) },
      )
      expect(decoded.imbalance).toEqual(
        oracle.imbalance === null
          ? null
          : {
              spread: normZero(oracle.imbalance.spread),
              bidPx: normZero(oracle.imbalance.bid_px),
              askPx: normZero(oracle.imbalance.ask_px),
              bidSz: normZero(oracle.imbalance.bid_sz),
              askSz: normZero(oracle.imbalance.ask_sz),
            },
      )
      expect(decoded.microstructureSignalV1).toEqual(
        oracle.microstructure_signal_v1 === null
          ? null
          : {
              schemaVersion: oracle.microstructure_signal_v1.schema_version,
              symbol: oracle.microstructure_signal_v1.symbol,
              horizon: oracle.microstructure_signal_v1.horizon,
              directionProbabilities: {
                up: normZero(oracle.microstructure_signal_v1.direction_probabilities.up),
                flat: normZero(oracle.microstructure_signal_v1.direction_probabilities.flat),
                down: normZero(oracle.microstructure_signal_v1.direction_probabilities.down),
              },
              uncertaintyBand: oracle.microstructure_signal_v1.uncertainty_band,
              expectedSpreadImpactBps: normZero(oracle.microstructure_signal_v1.expected_spread_impact_bps),
              expectedSlippageBps: normZero(oracle.microstructure_signal_v1.expected_slippage_bps),
              featureQualityStatus: oracle.microstructure_signal_v1.feature_quality_status,
              artifact: {
                modelId: oracle.microstructure_signal_v1.artifact.model_id,
                featureSchemaVersion: oracle.microstructure_signal_v1.artifact.feature_schema_version,
                trainingRunId: oracle.microstructure_signal_v1.artifact.training_run_id,
              },
            },
      )
    }
    // Leading UTF-8 BOM must be preserved (ignoreBOM: true) so strict non-empty trimming rejects it.
    const bomFixture = basePt1sFixture({
      microstructure_signal_v1: {
        ...baseMicro,
        uncertainty_band: '\uFEFFlow',
      },
    })
    expectFailureReason(decodeTaSignal(encodeSignal(bomFixture), defaultOptions), 'input')
  })

  test('enforces int32 bounds, version union bounds, truncation, UTF-8 continuation, and schema-before-identity precedence', () => {
    const encodeVarint = (unsigned: bigint): Buffer => {
      const out: number[] = []
      let value = unsigned
      while (value >= 0x80n) {
        out.push(Number((value & 0x7fn) | 0x80n))
        value >>= 7n
      }
      out.push(Number(value))
      return Buffer.from(out)
    }
    const encodeZigZag = (signed: bigint): Buffer => encodeVarint((signed << 1n) ^ (signed >> 63n))
    const encodeAvroStr = (value: string): Buffer => {
      const bytes = Buffer.from(value, 'utf8')
      return Buffer.concat([encodeZigZag(BigInt(bytes.byteLength)), bytes])
    }

    // Extreme valid 5-byte signed int32 values decode at wire level and fail with 'identity'.
    for (const version of [-2_147_483_648, 2_147_483_647]) {
      expectFailureReason(decodeTaSignal(encodeSignal(basePt1sFixture({ version }))), 'identity')
    }

    const prefix = Buffer.concat([
      encodeAvroStr('2026-09-11T14:00:01.250Z'),
      encodeAvroStr('2026-09-11T14:00:01Z'),
      encodeAvroStr('AAPL'),
      encodeZigZag(1n),
      Buffer.alloc(11), // is_final .. microstructure_signal_v1 = null
    ])

    // 6-byte int varint for version (branch 0 = int) and out-of-range version union branches (-1, 2).
    const intTooManyBytes = Buffer.concat([prefix, Buffer.from([0x00, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00])])
    const versionUnionNeg = Buffer.concat([prefix, encodeZigZag(-1n)])
    const versionUnionOob = Buffer.concat([prefix, encodeZigZag(2n)])
    // Truncated mid-string (claims 10 bytes, provides 3)
    const truncatedMidString = Buffer.concat([encodeZigZag(10n), Buffer.from('abc')])
    // Invalid UTF-8 continuation sequence (0xe2 0x28 0xa1)
    const invalidUtf8Continuation = Buffer.concat([encodeZigZag(3n), Buffer.from([0xe2, 0x28, 0xa1])])
    // Truncated mid-nested-record (macd branch 1 with only 1 of 3 doubles)
    const truncatedNestedMacd = Buffer.concat([
      encodeAvroStr('2026-09-11T14:00:01.250Z'),
      encodeAvroStr('2026-09-11T14:00:01Z'),
      encodeAvroStr('AAPL'),
      encodeZigZag(1n),
      Buffer.from([0x00, 0x00, 0x00, 0x02, 0, 0, 0, 0, 0, 0, 0, 0]),
    ])

    for (const payload of [
      intTooManyBytes,
      versionUnionNeg,
      versionUnionOob,
      truncatedMidString,
      invalidUtf8Continuation,
      truncatedNestedMacd,
    ]) {
      expectFailureReason(decodeTaSignal(frameAvro(payload)), 'schema')
    }

    // Schema-vs-identity precedence: invalid identity (version=1, is_final=null) + trailing byte must fail with 'schema'.
    const invalidIdentity = encodeSignal(basePt1sFixture({ version: 1, is_final: null }))
    expectFailureReason(decodeTaSignal(invalidIdentity), 'identity')
    const invalidIdentityWithTrailing = Buffer.allocUnsafe(invalidIdentity.byteLength + 1)
    invalidIdentity.copy(invalidIdentityWithTrailing, 0)
    invalidIdentityWithTrailing[invalidIdentity.byteLength] = 0x00
    expectFailureReason(decodeTaSignal(invalidIdentityWithTrailing), 'schema')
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
import { decodeTaSignal } from ${JSON.stringify(join(import.meta.dir, 'ta-signal.ts'))}
const [pt1sHex, pt1mHex, badHex, observedAtMsRaw] = process.argv.slice(2)
const observedAtMs = Number(observedAtMsRaw)
const pt1s = Result.getOrThrow(decodeTaSignal(Buffer.from(pt1sHex, 'hex')))
assert.equal(pt1s.window.size, 'PT1S')
assert.equal(pt1s.seq, '9007199254740993')
const pt1m = Result.getOrThrow(decodeTaSignal(Buffer.from(pt1mHex, 'hex'), { observedAtMs }))
assert.equal(pt1m.window.size, 'PT1M')
assert.equal(pt1m.eventTs, pt1m.window.start)
assert.equal(Result.isFailure(decodeTaSignal(Buffer.from(badHex, 'hex'), { observedAtMs })), true)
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

      const pt1sHex = encodeSignal(basePt1sFixture({ seq: 9007199254740993n })).toString('hex')
      const pt1mHex = encodeSignal(basePt1mFixture()).toString('hex')
      const badHex = encodeSignal(basePt1sFixture(), { schemaId: 8 }).toString('hex')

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

  test('external bundle has zero avsc/@platformatic/kafka references and runs under Node and Bun independent of cwd, NODE_PATH, and consumer hoisting', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'bayn-ta-signal-external-'))
    const bundleDir = join(tempDir, 'bundle')
    const cwdDir = join(tempDir, 'empty-cwd')
    const decoyDir = join(tempDir, 'decoy-consumer')
    try {
      mkdirSync(bundleDir, { recursive: true })
      mkdirSync(cwdDir, { recursive: true })
      mkdirSync(join(decoyDir, 'node_modules/avsc'), { recursive: true })
      writeFileSync(
        join(decoyDir, 'node_modules/avsc/package.json'),
        JSON.stringify({ name: 'avsc', version: '999.0.0', main: 'index.js' }),
      )
      writeFileSync(join(decoyDir, 'node_modules/avsc/index.js'), `throw new Error('decoy avsc loaded')\n`)
      const entry = join(tempDir, 'probe.ts')
      writeFileSync(
        entry,
        `import assert from 'node:assert/strict'
import { Result } from ${JSON.stringify(fileURLToPath(import.meta.resolve('effect')))}
import {
  decodeTaSignal,
  getTaSignalAvroSchemaFingerprintSha256,
} from ${JSON.stringify(join(import.meta.dir, 'ta-signal.ts'))}
const [pt1sHex, maxSeqHex, pt1mHex, badHex, expectedFp, observedAtMsRaw] = process.argv.slice(2)
const observedAtMs = Number(observedAtMsRaw)
assert.equal(getTaSignalAvroSchemaFingerprintSha256(), expectedFp)
const pt1s = Result.getOrThrow(decodeTaSignal(Buffer.from(pt1sHex, 'hex')))
assert.equal(pt1s.window.size, 'PT1S')
assert.equal(pt1s.seq, '9007199254740993')
const maxSeq = Result.getOrThrow(decodeTaSignal(Buffer.from(maxSeqHex, 'hex')))
assert.equal(maxSeq.seq, '9223372036854775807')
const pt1m = Result.getOrThrow(decodeTaSignal(Buffer.from(pt1mHex, 'hex'), { observedAtMs }))
assert.equal(pt1m.window.size, 'PT1M')
assert.equal(pt1m.eventTs, pt1m.window.start)
assert.equal(Result.isFailure(decodeTaSignal(Buffer.from(badHex, 'hex'), { observedAtMs })), true)
console.log('external-bundle-ok')
`,
      )
      const built = await Bun.build({
        entrypoints: [entry],
        target: 'node',
        outdir: bundleDir,
        external: ['tigerbeetle-node', '@platformatic/kafka'],
      })
      expect(built.success).toBe(true)

      const bundleCode = readFileSync(join(bundleDir, 'probe.js'), 'utf8')
      expect(bundleCode).not.toContain('@platformatic/kafka')
      expect(bundleCode).not.toContain('realpathSync')
      expect(bundleCode).not.toContain('createRequire')
      expect(bundleCode).not.toContain('"avsc"')
      expect(bundleCode).not.toContain("'avsc'")

      const pt1sHex = encodeSignal(basePt1sFixture({ seq: 9007199254740993n })).toString('hex')
      const maxSeqHex = encodeSignal(basePt1sFixture({ seq: 9_223_372_036_854_775_807n })).toString('hex')
      const pt1mHex = encodeSignal(basePt1mFixture()).toString('hex')
      const badHex = encodeSignal(basePt1sFixture(), { schemaId: 8 }).toString('hex')
      const expectedFp = canonicalType.fingerprint('SHA-256').toString('hex')

      const args = [
        join(bundleDir, 'probe.js'),
        pt1sHex,
        maxSeqHex,
        pt1mHex,
        badHex,
        expectedFp,
        String(defaultObservedAtMs),
      ]
      for (const [runtime, cwd] of [
        ['node', cwdDir],
        ['bun', cwdDir],
        ['node', decoyDir],
      ] as const) {
        const run = Bun.spawnSync([runtime, ...args], {
          cwd,
          env: { PATH: process.env['PATH'] },
          stdout: 'pipe',
          stderr: 'pipe',
        })
        expect({ runtime, cwd, exit: run.exitCode, stderr: run.stderr.toString() }).toEqual({
          runtime,
          cwd,
          exit: 0,
          stderr: '',
        })
        expect(run.stdout.toString()).toContain('external-bundle-ok')
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }, 30_000)
})
