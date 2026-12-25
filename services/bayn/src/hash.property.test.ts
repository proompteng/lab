import { expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import {
  canonicalHashV1Result,
  canonicalJsonEqualV1,
  canonicalJsonV1Result,
  canonicalJsonWithHashV1Result,
  sha256,
  stableU128,
  stableU64,
} from './hash'
import { freezeEvidence, isFrozenEvidence } from './immutable-evidence'
import { checkProperty } from './testing/property-test-support'

const safeKeyArb = fc.oneof(
  fc.string({ minLength: 0, maxLength: 16 }),
  fc.constantFrom('a', 'b', 'z', '', 'quote"key', 'slash\\key', 'ctrl\n\t\u0007', 'utf8-🚀-π', '0', '10', '2'),
)

const validStringArb = fc.oneof(
  fc.fullUnicodeString({ minLength: 0, maxLength: 48 }),
  fc.constantFrom('', 'plain-ascii', 'quote"and\\slash', 'ctrl\u0000\u0008\n\r\t\u001f', 'emoji-🚀-日本語'),
)

const finiteNumberArb = fc.oneof(
  fc.integer({ min: -1_000_000_000, max: 1_000_000_000 }),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.constantFrom(0, -0, 1, -1, 1e-7, 1e21),
)

const canonicalValueArb: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  leaf: fc.oneof(fc.constant(null), fc.boolean(), finiteNumberArb, validStringArb),
  array: fc.array(tie('value'), { maxLength: 6 }),
  object: fc.uniqueArray(fc.tuple(safeKeyArb, tie('value')), { selector: ([k]) => k, maxLength: 8 }).map((entries) => {
    const obj: Record<string, unknown> = {}
    for (const [key, val] of entries) {
      Object.defineProperty(obj, key, { value: val, enumerable: true, writable: true, configurable: true })
    }
    return obj
  }),
  value: fc.oneof({ depthSize: 'small', withCrossShrink: true }, tie('leaf'), tie('array'), tie('object')),
})).value

const cloneWithPermutedKeys = (value: unknown, seed: number): unknown => {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item, idx) => cloneWithPermutedKeys(item, seed + idx + 1))
  const keys = Object.keys(value)
  // Deterministic non-trivial permutation driven by seed.
  const rotated = keys
    .map((key, idx) => ({ key, rank: ((idx * 37 + seed * 17) ^ key.length) & 0xffff }))
    .sort((a, b) => a.rank - b.rank || a.key.localeCompare(b.key))
    .map((entry) => entry.key)
  const out: Record<string, unknown> = seed % 3 === 0 ? (Object.create(null) as Record<string, unknown>) : {}
  const record = value as Record<string, unknown>
  for (const key of rotated) {
    Object.defineProperty(out, key, {
      value: cloneWithPermutedKeys(record[key], seed + 3),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return out
}

test('property: canonicalJsonV1Result and canonicalHashV1Result are key-order invariant, JSON-parse round-trippable, and match streaming vs buffered SHA-256', () => {
  checkProperty(
    'canonical-json-permutation-and-streaming-parity',
    fc.property(canonicalValueArb, fc.integer({ min: 1, max: 10_000 }), (value, permSeed) => {
      const permuted = cloneWithPermutedKeys(value, permSeed)

      const jsonA = canonicalJsonV1Result(value)
      const jsonB = canonicalJsonV1Result(permuted)
      const streamHashA = canonicalHashV1Result(value)
      const streamHashB = canonicalHashV1Result(permuted)
      const withHashA = canonicalJsonWithHashV1Result(value)

      expect(Result.isSuccess(jsonA)).toBe(true)
      expect(Result.isSuccess(jsonB)).toBe(true)
      expect(Result.isSuccess(streamHashA)).toBe(true)
      expect(Result.isSuccess(streamHashB)).toBe(true)
      expect(Result.isSuccess(withHashA)).toBe(true)

      if (
        Result.isSuccess(jsonA) &&
        Result.isSuccess(jsonB) &&
        Result.isSuccess(streamHashA) &&
        Result.isSuccess(streamHashB) &&
        Result.isSuccess(withHashA)
      ) {
        expect(jsonA.success).toBe(jsonB.success)
        expect(streamHashA.success).toBe(streamHashB.success)
        expect(withHashA.success.body).toBe(jsonA.success)
        expect(withHashA.success.hash).toBe(streamHashA.success)
        expect(sha256(jsonA.success)).toBe(streamHashA.success)

        // JSON.parse round-trip + idempotent re-canonicalization.
        const reparsed: unknown = JSON.parse(jsonA.success)
        const reencoded = canonicalJsonV1Result(reparsed)
        expect(Result.isSuccess(reencoded)).toBe(true)
        if (Result.isSuccess(reencoded)) {
          expect(reencoded.success).toBe(jsonA.success)
        }

        // Structural equality agrees with canonical serialization.
        expect(canonicalJsonEqualV1(value, permuted)).toBe(true)
        expect(canonicalJsonEqualV1(permuted, value)).toBe(true)
        expect(canonicalJsonEqualV1(value, reparsed)).toBe(true)
      }
    }),
    200,
  )
})

test('property: frozen evidence WeakMap/WeakSet caches and large streaming chunks match unfrozen canonicalization byte-for-byte', () => {
  const largeRowArb = fc.record({
    zField: validStringArb,
    aNum: finiteNumberArb,
    mFlag: fc.boolean(),
    nested: fc.record({ k2: fc.integer({ min: -1000, max: 1000 }), k1: validStringArb }),
  })

  checkProperty(
    'canonical-json-frozen-cache-and-chunk-parity',
    fc.property(
      fc.array(largeRowArb, { minLength: 16, maxLength: 36 }),
      fc.integer({ min: 0, max: 500 }),
      (rows, extraRepeat) => {
        // Include a long payload string to cross INITIAL_CHUNK_SIZE and LARGE_BYTES_DIRECT_THRESHOLD.
        const payload = {
          rows,
          pad: 'x'.repeat(extraRepeat * 80),
          zeroNeg: -0,
          zeroPos: 0,
        }
        const frozenClone = freezeEvidence(cloneWithPermutedKeys(payload, 19))
        expect(isFrozenEvidence(frozenClone)).toBe(true)

        const unfrozenJson = canonicalJsonV1Result(payload)
        const unfrozenHash = canonicalHashV1Result(payload)

        // Exercise both cold and warm frozen cache paths.
        const frozenJson1 = canonicalJsonV1Result(frozenClone)
        const frozenHash1 = canonicalHashV1Result(frozenClone)
        const frozenJson2 = canonicalJsonV1Result(frozenClone)
        const frozenHash2 = canonicalHashV1Result(frozenClone)
        const frozenWithHash = canonicalJsonWithHashV1Result(frozenClone)

        expect(Result.isSuccess(unfrozenJson)).toBe(true)
        expect(Result.isSuccess(unfrozenHash)).toBe(true)
        expect(frozenJson1).toEqual(unfrozenJson)
        expect(frozenJson2).toEqual(unfrozenJson)
        expect(frozenHash1).toEqual(unfrozenHash)
        expect(frozenHash2).toEqual(unfrozenHash)
        expect(Result.isSuccess(frozenWithHash)).toBe(true)
        if (Result.isSuccess(frozenWithHash) && Result.isSuccess(unfrozenJson) && Result.isSuccess(unfrozenHash)) {
          expect(frozenWithHash.success.body).toBe(unfrozenJson.success)
          expect(frozenWithHash.success.hash).toBe(unfrozenHash.success)
        }
        expect(canonicalJsonEqualV1(payload, frozenClone)).toBe(true)
        expect(canonicalJsonEqualV1(-0, 0)).toBe(true)
      },
    ),
    60,
  )
})

test('property: canonical JSON fails closed on every non-canonical JavaScript value', () => {
  const loneSurrogateArb = fc.integer({ min: 0xd800, max: 0xdfff }).map((cp) => `bad-${String.fromCharCode(cp)}-tail`)

  const invalidValueArb = fc.oneof(
    fc.constantFrom(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      undefined,
      1n,
      Symbol('k'),
      () => 1,
    ),
    loneSurrogateArb,
    loneSurrogateArb.map((key) => ({ [key]: 1 })),
    fc.integer({ min: 1, max: 5 }).map((len) => {
      const sparse: unknown[] = []
      sparse.length = len
      return sparse
    }),
    fc.constantFrom(new Date('2026-12-21T00:00:00.000Z'), new Map([['a', 1]]), new Set([1])),
    fc.constant(null).map(() => {
      const obj: Record<string, unknown> = {}
      Object.defineProperty(obj, 'getter', { enumerable: true, get: () => 42 })
      return obj
    }),
    fc.constant(null).map(() => {
      const obj: Record<string, unknown> = {}
      Object.defineProperty(obj, 'hidden', { enumerable: false, value: 42 })
      return obj
    }),
    fc.constant(null).map(() => ({ [Symbol('sym')]: 1 })),
    fc.constant(null).map(() => {
      const cyclic: Record<string, unknown> = { a: 1 }
      cyclic['self'] = cyclic
      return cyclic
    }),
    fc.constant(null).map(() => {
      const arr: unknown[] = [1]
      arr.push(arr)
      return arr
    }),
  )

  checkProperty(
    'canonical-json-invalid-values-fail-closed',
    fc.property(invalidValueArb, (badValue) => {
      const jsonRes = canonicalJsonV1Result(badValue)
      const hashRes = canonicalHashV1Result(badValue)
      const bothRes = canonicalJsonWithHashV1Result(badValue)

      expect(Result.isFailure(jsonRes)).toBe(true)
      expect(Result.isFailure(hashRes)).toBe(true)
      expect(Result.isFailure(bothRes)).toBe(true)
      expect(canonicalJsonEqualV1(badValue, badValue)).toBe(false)
    }),
    150,
  )
})

test('property: stableU64 and stableU128 are deterministic, strictly positive, and within exact unsigned bit bounds', () => {
  const maxU64 = (1n << 64n) - 1n
  const maxU128 = (1n << 128n) - 1n

  checkProperty(
    'stable-unsigned-hashes-bounds',
    fc.property(fc.array(fc.string({ maxLength: 24 }), { minLength: 1, maxLength: 6 }), (parts) => {
      const u64a = stableU64(...parts)
      const u64b = stableU64(...parts)
      const u128a = stableU128(...parts)
      const u128b = stableU128(...parts)

      expect(u64a).toBe(u64b)
      expect(u128a).toBe(u128b)
      expect(u64a).toBeGreaterThanOrEqual(1n)
      expect(u64a).toBeLessThanOrEqual(maxU64)
      expect(u128a).toBeGreaterThanOrEqual(1n)
      expect(u128a).toBeLessThanOrEqual(maxU128)
    }),
    150,
  )
})
