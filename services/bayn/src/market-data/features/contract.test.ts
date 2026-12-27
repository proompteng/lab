import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import type { IntradayBar } from '../intraday/model'
import { intradayInstantNanos } from '../intraday/time'
import {
  decodeRollingMarketFeature,
  featureBarContentHash,
  featureMatchesBars,
  type RollingMarketFeature,
} from './contract'

const fixture: unknown = JSON.parse(
  readFileSync(new URL('./fixtures/observed-price-window-v1.json', import.meta.url), 'utf8'),
)
const feature = () => Result.getOrThrow(decodeRollingMarketFeature(fixture))
const start = Date.parse('2026-09-11T13:30:00Z')
const bars = (): readonly IntradayBar[] =>
  Array.from({ length: 30 }, (_, index) => ({
    provider: 'alpaca',
    universeId: 'test-equity-v1',
    universeSymbolHash: feature().material.universeSymbolHash,
    feed: 'iex',
    channel: 'bars',
    marketSession: 'regular',
    delayClass: 'real_time_exchange_only',
    symbol: 'AAPL',
    eventAt: new Date(start + index * 60_000).toISOString(),
    ingestedAt: new Date(start + (index + 1) * 60_000 + 1000).toISOString(),
    sourceTopic: 'torghut.bars.1m.v1',
    sourcePartition: 0,
    sourceOffset: String(index),
    final: true,
    open: 100 + index,
    high: 102 + index,
    low: 99 + index,
    close: 101 + index,
    volume: 10.25,
    vwap: 100.5 + index,
    tradeCount: '2',
    schemaVersion: 1,
  }))
const rehash = (changed: RollingMarketFeature): RollingMarketFeature => ({
  ...changed,
  featureId: Result.getOrThrow(canonicalHashV1Result(changed.material)),
})

describe('Dorvud rolling feature wire contract', () => {
  test('accepts only bounded IEX windows contained in one computation segment', () => {
    const original = feature()
    for (const [startAt, accepted] of [
      ['2026-09-11T11:50:00Z', false],
      ['2026-09-11T12:00:00Z', true],
      ['2026-09-11T13:00:00Z', true],
      ['2026-09-11T13:20:00Z', false],
      ['2026-09-11T13:30:00Z', true],
      ['2026-09-11T19:30:00Z', true],
      ['2026-09-11T19:50:00Z', false],
      ['2026-09-11T20:00:00Z', true],
      ['2026-09-11T20:50:00Z', false],
    ] as const) {
      const shift = Date.parse(startAt) - original.material.windowStartMs
      const nanos = BigInt(shift) * 1_000_000n
      const changed = rehash({
        ...original,
        computedAtMs: original.computedAtMs + shift,
        material: {
          ...original.material,
          windowStartMs: original.material.windowStartMs + shift,
          windowEndMs: original.material.windowEndMs + shift,
          inputs: original.material.inputs.map((input) => ({
            ...input,
            eventTimeNanos: String(BigInt(input.eventTimeNanos) + nanos),
            ingestionTimeNanos: String(BigInt(input.ingestionTimeNanos) + nanos),
          })),
        },
      })
      expect(Result.isSuccess(decodeRollingMarketFeature(changed))).toBe(accepted)
    }
  })

  test('decodes the Kotlin-produced fixture with identical definition and content identity', () => {
    const value = feature()
    expect(value.featureId).toBe(Result.getOrThrow(canonicalHashV1Result(value.material)))
    expect(value.material.values).toEqual({
      referencePriceMicros: '100000000',
      rangeHighPriceMicros: '131000000',
      rangeLowPriceMicros: '99000000',
      lastClosePriceMicros: '130000000',
      totalVolumeMicros: '307500000',
    })
    expect(Result.getOrThrow(featureMatchesBars(value, bars()))).toBe(true)
  })

  test('bar commitments preserve canonical escapes, nanoseconds, binary64 bits and null markers', () => {
    const bar = {
      ...bars()[0]!,
      symbol: 'A"\\\n\u0000é💹',
      ingestedAt: '2026-09-11T13:31:01.123456789Z',
      open: 100.00000000000001,
      volume: -0,
      vwap: null,
      tradeCount: null,
    }
    const expected = Result.getOrThrow(
      canonicalHashV1Result([
        'alpaca',
        'test-equity-v1',
        bar.universeSymbolHash,
        'iex',
        'regular',
        'real_time_exchange_only',
        bar.symbol,
        '1789133400000000000',
        '1789133461123456789',
        'bars',
        'true',
        '1',
        '4059000000000001',
        '4059800000000000',
        '4058c00000000000',
        '4059400000000000',
        '8000000000000000',
        'null',
        'null',
      ]),
    )
    expect(Result.getOrThrow(featureBarContentHash(bar))).toBe(expected)
    bar.open = 100
    expect(Result.getOrThrow(featureBarContentHash(bar))).not.toBe(expected)
  })

  test('bar commitments retain canonical error paths for malformed inputs', () => {
    const bar = { ...bars()[0]! }
    for (const [symbol, reason] of [
      ['\ud800', 'invalid-unicode-surrogate'],
      [undefined, 'non-json-type'],
    ] as const) {
      Object.assign(bar, { symbol })
      const result = featureBarContentHash(bar)
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result))
        expect(result.failure).toMatchObject({ reason: 'hash', cause: { path: '$[6]', reason } })
    }
  })

  test('matches exact sub-millisecond source identity and rejects its millisecond archive truncation', () => {
    for (const nanos of [1, 999_999, 1_000_001, 321_780_322, 999_999_999]) {
      const exactBars = bars().map((bar) => ({
        ...bar,
        ingestedAt: `${bar.ingestedAt.slice(0, 20)}${String(nanos).padStart(9, '0')}Z`,
      }))
      const original = feature()
      const precise = rehash({
        ...original,
        material: {
          ...original.material,
          inputs: exactBars.map((bar) => ({
            eventTimeNanos: String(intradayInstantNanos(bar.eventAt)),
            ingestionTimeNanos: String(intradayInstantNanos(bar.ingestedAt)),
            sourceTopic: bar.sourceTopic,
            sourcePartition: bar.sourcePartition,
            sourceOffset: bar.sourceOffset,
            contentHash: Result.getOrThrow(featureBarContentHash(bar)),
          })),
        },
      })
      expect(Result.getOrThrow(featureMatchesBars(precise, exactBars))).toBe(true)
      const truncated = exactBars.map((bar) => ({ ...bar, ingestedAt: `${bar.ingestedAt.slice(0, 23)}Z` }))
      expect(Result.getOrThrow(featureMatchesBars(precise, truncated))).toBe(false)
    }
  })

  test('retains canonical identities regardless of wire property order and changing input revisions', () => {
    const value = feature()
    const reverseKeys = (entry: unknown): unknown =>
      Array.isArray(entry)
        ? entry.map(reverseKeys)
        : entry !== null && typeof entry === 'object'
          ? Object.fromEntries(
              Object.entries(entry)
                .reverse()
                .map(([key, nested]) => [key, reverseKeys(nested)]),
            )
          : entry
    for (let revision = 0; revision < 40; revision++) {
      const changed = rehash({
        ...value,
        material: {
          ...value.material,
          inputs: value.material.inputs.map((input) => ({
            ...input,
            sourceOffset: String(BigInt(input.sourceOffset) + BigInt(revision) * 100n),
          })),
          values: { ...value.material.values, totalVolumeMicros: String(revision * 1_000_000) },
        },
      })
      expect(Result.getOrThrow(decodeRollingMarketFeature(reverseKeys(changed)))).toEqual(changed)
    }
  })

  test('rejects unknown properties before hashing decoded material', () => {
    const value = feature()
    const invalid = [
      { ...value, unknown: 1 },
      { ...value, material: { ...value.material, unknown: 1 } },
      { ...value, material: { ...value.material, values: { ...value.material.values, unknown: 1 } } },
      {
        ...value,
        material: {
          ...value.material,
          inputs: value.material.inputs.map((input) => ({ ...input, unknown: 1 })),
        },
      },
    ]
    for (const input of invalid) expect(Result.isFailure(decodeRollingMarketFeature(input))).toBe(true)
  })

  test('bounds source offsets and partitions to the Kafka wire integer domains', () => {
    const value = feature()
    for (const [offset, accepted] of [
      ['9223372036854775807', true],
      ['9223372036854775808', false],
      ['-1', false],
      ['01', false],
    ] as const) {
      const inputs = value.material.inputs.map((input, index) =>
        index === 0 ? { ...input, sourceOffset: offset } : input,
      )
      expect(
        Result.isSuccess(decodeRollingMarketFeature(rehash({ ...value, material: { ...value.material, inputs } }))),
      ).toBe(accepted)
    }
    const inputs = value.material.inputs.map((input, index) =>
      index === 0 ? { ...input, sourcePartition: 2_147_483_648 } : input,
    )
    expect(
      Result.isFailure(decodeRollingMarketFeature(rehash({ ...value, material: { ...value.material, inputs } }))),
    ).toBe(true)
  })

  test('rejects tampering and unsupported definitions', () => {
    const value = feature()
    expect(Result.isFailure(decodeRollingMarketFeature({ ...value, featureId: '0'.repeat(64) }))).toBe(true)
    expect(
      Result.isFailure(
        decodeRollingMarketFeature(
          rehash({ ...value, material: { ...value.material, definitionHash: '0'.repeat(64) } }),
        ),
      ),
    ).toBe(true)
  })

  test('rejects absent range-completion input and future availability even with a matching hash', () => {
    const value = feature()
    expect(
      Result.isFailure(
        decodeRollingMarketFeature(
          rehash({ ...value, material: { ...value.material, inputs: value.material.inputs.slice(0, -1) } }),
        ),
      ),
    ).toBe(true)
    const inputs = value.material.inputs.map((input, index) =>
      index === 0 ? { ...input, ingestionTimeNanos: String(BigInt(value.computedAtMs + 6000) * 1_000_000n) } : input,
    )
    expect(
      Result.isFailure(decodeRollingMarketFeature(rehash({ ...value, material: { ...value.material, inputs } }))),
    ).toBe(true)
  })

  test('corrected and mixed-feed raw bars cannot join an old feature', () => {
    const changed = bars().map((bar, index) => (index === 12 ? { ...bar, high: 200, sourceOffset: '100' } : bar))
    expect(Result.getOrThrow(featureMatchesBars(feature(), changed))).toBe(false)
    const mixed = bars().map((bar): IntradayBar => ({ ...bar, feed: 'sip', delayClass: 'real_time_consolidated' }))
    expect(Result.getOrThrow(featureMatchesBars(feature(), mixed))).toBe(false)
  })

  test('preserves offsets larger than JavaScript safe integers', () => {
    const value = feature()
    const changed = rehash({
      ...value,
      material: {
        ...value.material,
        inputs: value.material.inputs.map((input) => ({
          ...input,
          sourceOffset: String(BigInt(input.sourceOffset) + 9_007_199_254_740_992n),
        })),
      },
    })
    expect(Result.getOrThrow(decodeRollingMarketFeature(changed)).material.inputs[0]?.sourceOffset).toBe(
      '9007199254740992',
    )
  })
})
