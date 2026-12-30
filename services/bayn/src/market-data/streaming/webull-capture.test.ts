import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { Result } from 'effect'

import { WebullRequestState, WebullSession } from '../webull-contract'
import { decodeWebullCapture, WebullCaptureKind, WebullProducerClockDirection } from './webull-capture'

const receivedAt = '2026-11-05T14:32:02.123456789Z'
const bar = {
  time: '2026-11-05T14:31:00.000+0000',
  trading_session: 'RTH',
  open: '123.450000000000000001',
  high: '124',
  low: '122',
  close: '123.46',
  volume: '1000.25',
}
const group = { symbol: 'AAPL', delay_minutes: '0', result: [bar] }
const request = {
  symbols: ['AAPL', 'SPY'],
  category: 'US_STOCK',
  timespan: 'M1',
  count: '5',
  real_time_required: true,
  trading_sessions: 'PRE,RTH,ATH',
  start_time: Date.parse('2026-11-05T14:27:00Z'),
  end_time: Date.parse('2026-11-05T14:32:00Z') - 1,
}
const source = {
  type: 'http',
  endpoint: '/market-data/stocks/bars/list',
  requestedSymbols: request.symbols,
  query: {},
  requestBody: JSON.stringify(request),
}
const record = (body = JSON.stringify({ result: [group] }), overrides: Record<string, unknown> = {}) => {
  const payload = Buffer.from(body)
  return {
    topic: 'dorvud.webull.raw.v1',
    partition: 0,
    offset: '42',
    timestampMs: Date.parse(receivedAt),
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      captureId: '8e8cfeb4-538f-42bd-b2bf-ed0000000001',
      receivedAt,
      source,
      payloadBase64: payload.toString('base64'),
      payloadSha256: createHash('sha256').update(payload).digest('hex'),
      ...overrides,
    }),
  }
}
const bars = (value = record()) => {
  const decoded = Result.getOrThrow(decodeWebullCapture(value))
  if (decoded.kind !== WebullCaptureKind.Bars) throw new Error('Expected a native bar batch')
  return decoded
}

test('native M1 decoding preserves exact decimals, capture identity, nanoseconds and Kafka provenance', () => {
  const native = record(),
    decoded = bars(native)
  expect(decoded.bars).toEqual([
    {
      symbol: 'AAPL',
      startMs: Date.parse(bar.time),
      session: WebullSession.Regular,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
    },
  ])
  expect(decoded.receipt.receivedAt).toBe(receivedAt)
  expect(decoded.receipt.sourceOffset).toBe('42')
  expect(decoded.receipt.recordHash).toBe(createHash('sha256').update(native.value).digest('hex'))
  expect(decoded.requests.map((entry) => [entry.symbol, entry.state])).toEqual([
    ['AAPL', WebullRequestState.Observed],
    ['SPY', WebullRequestState.Omitted],
  ])
})

test('cached and unfinished bars are excluded while completed peers and empty request states remain explicit', () => {
  const decoded = bars(
    record(
      JSON.stringify({
        result: [
          {
            ...group,
            result: [
              { ...bar, time: '2026-11-04T20:00:00.000+0000', trading_session: 'OVN' },
              bar,
              { ...bar, time: '2026-11-05T14:32:00.000+0000' },
            ],
          },
          { symbol: 'SPY', delay_minutes: 0, result: [] },
        ],
      }),
    ),
  )
  expect(decoded.bars).toHaveLength(1)
  expect(decoded.requests).toEqual([
    { symbol: 'AAPL', state: WebullRequestState.Observed, observations: 1, excluded: 2 },
    { symbol: 'SPY', state: WebullRequestState.Empty, observations: 0, excluded: 0 },
  ])
  expect(
    bars(record(JSON.stringify({ result: [{ ...group, result: [{ ...bar, time: '2026-11-04T20:00:00.000+0000' }] }] })))
      .requests[0]?.state,
  ).toBe(WebullRequestState.Excluded)
})

test('Webull extended-session bars retain their provider label outside IEX entitlement hours', () => {
  const at = '2026-11-05T10:32:02.123456789Z'
  const native = record(
    JSON.stringify({
      result: [{ ...group, result: [{ ...bar, time: '2026-11-05T10:31:00.000+0000', trading_session: 'PRE' }] }],
    }),
    {
      receivedAt: at,
      source: {
        ...source,
        requestBody: JSON.stringify({
          ...request,
          start_time: Date.parse('2026-11-05T10:27:00Z'),
          end_time: Date.parse('2026-11-05T10:32:00Z') - 1,
        }),
      },
    },
  )
  expect(bars({ ...native, timestampMs: Date.parse(at) }).bars[0]?.session).toBe(WebullSession.Pre)
})

test('delayed, duplicate, unrequested and malformed bar data never become usable context', () => {
  const invalid = [
    { result: [{ ...group, delay_minutes: '15' }] },
    { result: [group, group] },
    { result: [{ ...group, symbol: 'MSFT' }] },
    { result: [{ ...group, result: [bar, bar] }] },
    { result: [{ ...group, result: [{ ...bar, time: '2026-02-31T14:31:00.000+0000' }] }] },
    { result: [{ ...group, result: [{ ...bar, time: '2026-11-05T14:31:01.000+0000' }] }] },
    { result: [{ ...group, result: [{ ...bar, trading_session: 'OVN' }] }] },
    { result: [{ ...group, result: [{ ...bar, open: '0' }] }] },
    { result: [{ ...group, result: [{ ...bar, low: '125' }] }] },
    { result: [{ ...group, result: [{ ...bar, volume: '-1' }] }] },
    { result: [{ ...group, result: [{ ...bar, open: 123.45 }] }] },
  ]
  for (const value of invalid) expect(Result.isFailure(decodeWebullCapture(record(JSON.stringify(value))))).toBe(true)
})

test('capture hashes, exact base64, provider identity and envelope version are checked before use', () => {
  for (const fields of [
    { payloadSha256: '0'.repeat(64) },
    { payloadBase64: 'e30= ' },
    { provider: 'alpaca' },
    { feed: 'iex' },
    { version: 2 },
    { receivedAt: '2026-02-31T14:32:02.123456789Z' },
    { source: { ...source, endpoint: '/trading/orders/create' } },
  ])
    expect(Result.isFailure(decodeWebullCapture(record(undefined, fields)))).toBe(true)
  const bytes = Buffer.from([0xff])
  expect(
    Result.isFailure(
      decodeWebullCapture(
        record(undefined, {
          payloadBase64: bytes.toString('base64'),
          payloadSha256: createHash('sha256').update(bytes).digest('hex'),
        }),
      ),
    ),
  ).toBe(true)
})

test('request metadata must reproduce the real-time request and completed five-minute window', () => {
  const bodies = [
    { ...request, real_time_required: false },
    { ...request, symbols: ['SPY'] },
    { ...request, end_time: request.end_time + 60000 },
    { ...request, start_time: request.start_time + 1 },
    { ...request, start_time: request.start_time - 60000 },
    { ...request, trading_sessions: 'RTH,RTH' },
  ]
  for (const body of bodies)
    expect(
      Result.isFailure(
        decodeWebullCapture(record(undefined, { source: { ...source, requestBody: JSON.stringify(body) } })),
      ),
    ).toBe(true)
})

test('Kafka coordinates and the producer clock cannot be omitted or relabeled', () => {
  const native = record()
  const invalid = [
    { ...native, partition: -1 },
    { ...native, partition: 2147483648 },
    { ...native, offset: '9223372036854775808' },
    { ...native, offset: 'wrong' },
    { ...native, timestampMs: native.timestampMs + 5001 },
    { topic: native.topic, partition: native.partition, offset: native.offset, value: native.value },
  ]
  for (const value of invalid) expect(Result.isFailure(decodeWebullCapture(value))).toBe(true)
})

test.each([-5001, 5001])(
  'producer clock rejections expose the signed difference %i without inferring its cause',
  (difference) => {
    const native = record()
    const decoded = decodeWebullCapture({ ...native, timestampMs: native.timestampMs + difference })
    expect(Result.isFailure(decoded)).toBe(true)
    if (!Result.isFailure(decoded)) throw new Error('Expected a producer clock rejection')
    expect(decoded.failure).toMatchObject({
      _tag: 'WebullProducerClockError',
      message: 'Webull timestamp violates the producer clock contract',
      producerClock: {
        kafkaTimestampMs: native.timestampMs + difference,
        collectorReceivedAtMs: native.timestampMs,
        kafkaMinusCollectorReceiptMs: difference,
        maximumDifferenceMs: 5000,
        direction:
          difference > 0
            ? WebullProducerClockDirection.KafkaAfterCollectorReceipt
            : WebullProducerClockDirection.KafkaBeforeCollectorReceipt,
      },
    })
  },
)

test('the inclusive producer clock bound preserves successful native output and nanosecond receipts', () => {
  const native = record()
  const expected = bars(native)
  for (const difference of [-5000, 0, 5000])
    expect(bars({ ...native, timestampMs: native.timestampMs + difference })).toEqual(expected)
})

const encodeVarint = (value: number | bigint): number[] => {
  let remaining = BigInt(value)
  const out: number[] = []
  while (remaining >= 0x80n) {
    out.push(Number((remaining & 0x7fn) | 0x80n))
    remaining >>= 7n
  }
  out.push(Number(remaining))
  return out
}

const pbBytesField = (fieldNumber: number, payload: Uint8Array): Buffer =>
  Buffer.concat([
    Buffer.from(encodeVarint((fieldNumber << 3) | 2)),
    Buffer.from(encodeVarint(payload.byteLength)),
    Buffer.from(payload),
  ])

const pbStringField = (fieldNumber: number, value: string): Buffer =>
  pbBytesField(fieldNumber, Buffer.from(value, 'utf-8'))

const encodeTickPayload = (input: {
  readonly symbol: string
  readonly instrumentId: string
  readonly timestampMs: string
  readonly session?: string
  readonly tradeClock: string
  readonly price: string
  readonly volume: string
  readonly side?: string
}): Buffer => {
  const basic = Buffer.concat([
    pbStringField(1, input.symbol),
    pbStringField(2, input.instrumentId),
    pbStringField(3, input.timestampMs),
    ...(input.session === undefined ? [] : [pbStringField(4, input.session)]),
  ])
  return Buffer.concat([
    pbBytesField(1, basic),
    pbStringField(2, input.tradeClock),
    pbStringField(3, input.price),
    pbStringField(4, input.volume),
    ...(input.side === undefined ? [] : [pbStringField(5, input.side)]),
  ])
}

const encodeQuotePayload = (input: {
  readonly symbol: string
  readonly instrumentId: string
  readonly timestampMs: string
  readonly session?: string
  readonly asks: readonly (readonly [string, string])[]
  readonly bids: readonly (readonly [string, string])[]
}): Buffer => {
  const basic = Buffer.concat([
    pbStringField(1, input.symbol),
    pbStringField(2, input.instrumentId),
    pbStringField(3, input.timestampMs),
    ...(input.session === undefined ? [] : [pbStringField(4, input.session)]),
  ])
  const encodeLevel = (fieldNumber: number, [price, size]: readonly [string, string]) =>
    pbBytesField(fieldNumber, Buffer.concat([pbStringField(1, price), pbStringField(2, size)]))
  return Buffer.concat([
    pbBytesField(1, basic),
    ...input.asks.map((level) => encodeLevel(2, level)),
    ...input.bids.map((level) => encodeLevel(3, level)),
  ])
}

const mqttRecord = (topic: 'tick' | 'quote' | 'notice', payload: Buffer, overrides: Record<string, unknown> = {}) => {
  const native = {
    topic: 'dorvud.webull.raw.v1',
    partition: 0,
    offset: '99',
    timestampMs: Date.parse(receivedAt),
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      captureId: '8e8cfeb4-538f-42bd-b2bf-ed0000000003',
      receivedAt,
      source: { type: 'mqtt', sessionId: '8e8cfeb4-538f-42bd-b2bf-ed0000000002', topic },
      payloadBase64: payload.toString('base64'),
      payloadSha256: createHash('sha256').update(payload).digest('hex'),
      ...overrides,
    }),
  }
  return native
}

test('MQTT notice stays ignored, invalid tick bytes fail closed, and collector gaps retain their scope', () => {
  const notice = Result.getOrThrow(decodeWebullCapture(mqttRecord('notice', Buffer.from('{}'))))
  expect(notice.kind).toBe(WebullCaptureKind.Ignored)
  expect(Result.isFailure(decodeWebullCapture(mqttRecord('tick', Buffer.from('binary payload'))))).toBe(true)
  const gap = Result.getOrThrow(
    decodeWebullCapture(
      record(JSON.stringify({ channel: 'bars', symbols: ['AAPL'], reason: 'timeout' }), {
        source: { type: 'collector', operation: 'gap' },
      }),
    ),
  )
  expect(gap.kind).toBe(WebullCaptureKind.Gap)
  if (gap.kind !== WebullCaptureKind.Gap) throw new Error('Expected a scoped gap')
  expect(gap.gap.symbols).toEqual(['AAPL'])
  const mqttGap = Result.getOrThrow(
    decodeWebullCapture(
      record(
        JSON.stringify({
          channel: 'mqtt',
          sessionId: '8e8cfeb4-538f-42bd-b2bf-ed0000000002',
          reason: 'connection_closed',
        }),
        { source: { type: 'collector', operation: 'gap' } },
      ),
    ),
  )
  expect(mqttGap.kind).toBe(WebullCaptureKind.Gap)
  if (mqttGap.kind !== WebullCaptureKind.Gap) throw new Error('Expected an MQTT gap')
  expect(mqttGap.gap.sessionId).toBe('8e8cfeb4-538f-42bd-b2bf-ed0000000002')
})

test('decodes native Webull MQTT protobuf ticks matching WebullCaptureTest.kt without inferring date from Tick.time', () => {
  const payload = encodeTickPayload({
    symbol: 'TEST',
    instrumentId: '123',
    timestampMs: '1793610298520',
    session: 'RTH',
    tradeClock: '04:04:58',
    price: '1.123456789123456789',
    volume: '12',
    side: 'B',
  })
  const decoded = Result.getOrThrow(decodeWebullCapture(mqttRecord('tick', payload)))
  expect(decoded.kind).toBe(WebullCaptureKind.Tick)
  if (decoded.kind !== WebullCaptureKind.Tick) throw new Error('Expected tick')
  expect(decoded.sessionId).toBe('8e8cfeb4-538f-42bd-b2bf-ed0000000002')
  expect(decoded.tick).toEqual({
    symbol: 'TEST',
    instrumentId: '123',
    providerMessageAtMs: 1793610298520,
    providerSession: 'RTH',
    tradeClock: '04:04:58',
    price: '1.123456789123456789',
    volume: '12',
    providerSide: 'B',
  })
  // Unknown non-length-delimited fields (varint=0, 64-bit=1, 32-bit=5) skip safely.
  const withUnknownFields = Buffer.concat([
    payload,
    Buffer.from(encodeVarint((9 << 3) | 0)),
    Buffer.from(encodeVarint(42)),
    Buffer.from(encodeVarint((10 << 3) | 1)),
    Buffer.alloc(8, 1),
    Buffer.from(encodeVarint((11 << 3) | 5)),
    Buffer.alloc(4, 2),
  ])
  const decodedWithUnknown = Result.getOrThrow(decodeWebullCapture(mqttRecord('tick', withUnknownFields)))
  expect(decodedWithUnknown.kind).toBe(WebullCaptureKind.Tick)
})

test('decodes real WebullMqttTest.kt quote bytes (field 2=asks, field 3=bids) and selects best positive levels', () => {
  const realBytes = Buffer.from(
    'CisKBEFBUEwSD3Rlc3QtaW5zdHJ1bWVudBoNMTc5MzQwNDgwMDE2MSIDUlRIEiMKFDEuMTIzNDU2Nzg5MTIzNDU2Nzg5EgswLjAwMDAwMDAwMRoGCgEwEgEw',
    'base64',
  )
  const decoded = Result.getOrThrow(decodeWebullCapture(mqttRecord('quote', realBytes)))
  expect(decoded.kind).toBe(WebullCaptureKind.Quote)
  if (decoded.kind !== WebullCaptureKind.Quote) throw new Error('Expected quote')
  expect(decoded.quote).toEqual({
    symbol: 'AAPL',
    instrumentId: 'test-instrument',
    providerMessageAtMs: 1793404800161,
    providerSession: 'RTH',
    bidPrice: null,
    bidSize: null,
    askPrice: '1.123456789123456789',
    askSize: '0.000000001',
  })

  const twoSided = encodeQuotePayload({
    symbol: 'MSFT',
    instrumentId: 'inst-msft',
    timestampMs: '1793404800500',
    session: 'RTH',
    asks: [
      ['410.20', '200'],
      ['410.10', '100'],
      ['410.05', '0'],
    ],
    bids: [
      ['409.90', '150'],
      ['410.00', '300'],
      ['0', '0'],
    ],
  })
  const decodedTwoSided = Result.getOrThrow(decodeWebullCapture(mqttRecord('quote', twoSided)))
  expect(decodedTwoSided.kind).toBe(WebullCaptureKind.Quote)
  if (decodedTwoSided.kind !== WebullCaptureKind.Quote) throw new Error('Expected quote')
  expect(decodedTwoSided.quote.askPrice).toBe('410.10')
  expect(decodedTwoSided.quote.askSize).toBe('100')
  expect(decodedTwoSided.quote.bidPrice).toBe('410.00')
  expect(decodedTwoSided.quote.bidSize).toBe('300')
})

test('rejects malformed protobuf, non-13-digit Basic.timestamp, zero tick price, and MQTT producer clock drift', () => {
  const validTick = encodeTickPayload({
    symbol: 'AAPL',
    instrumentId: '1',
    timestampMs: '1793610298520',
    tradeClock: '04:04:58',
    price: '100.5',
    volume: '10',
  })
  const invalidPayloads = [
    Buffer.from([0x00]), // zero tag
    Buffer.from([0x0b]), // deprecated group wire type 3
    Buffer.from([0x08, 0x80]), // truncated varint
    Buffer.from([0x0a, 0x05, 0x01, 0x02]), // truncated length-delimited field
    encodeTickPayload({
      symbol: 'AAPL',
      instrumentId: '1',
      timestampMs: '04:04:58',
      tradeClock: '04:04:58',
      price: '100',
      volume: '1',
    }),
    encodeTickPayload({
      symbol: 'AAPL',
      instrumentId: '1',
      timestampMs: '1793610298520',
      tradeClock: '04:04:58',
      price: '0',
      volume: '1',
    }),
    encodeTickPayload({
      symbol: 'AAPL',
      instrumentId: '1',
      timestampMs: '1793610298520',
      tradeClock: ' ',
      price: '100',
      volume: '1',
    }),
  ]
  for (const payload of invalidPayloads) {
    expect(Result.isFailure(decodeWebullCapture(mqttRecord('tick', payload)))).toBe(true)
  }
  const base = mqttRecord('tick', validTick)
  expect(Result.isFailure(decodeWebullCapture({ ...base, timestampMs: base.timestampMs + 5001 }))).toBe(true)
  expect(Result.isFailure(decodeWebullCapture({ ...base, timestampMs: base.timestampMs - 5001 }))).toBe(true)
})
