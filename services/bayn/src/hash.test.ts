import { describe, expect, test } from 'bun:test'
import { DateTime, Effect, Result } from 'effect'
import fc from 'fast-check'

import {
  attachVerifiedFrozenCanonicalBytes,
  canonicalHashV1Effect,
  canonicalHashV1Result,
  canonicalJsonV1Result,
  canonicalJsonEqualV1,
  canonicalJsonWithHashV1Effect,
  canonicalJsonWithHashV1Result,
  canonicalUtf8BytesV1Result,
  renderCanonicalJsonFailure,
  sha256,
  sha256Effect,
  stableU128,
  stableU64,
  type CanonicalJsonFailure,
} from './hash'
import { freezeEvidence } from './immutable-evidence'
import { checkProperty } from './testing/property-test-support'

const failureOf = <A>(result: Result.Result<A, CanonicalJsonFailure>): CanonicalJsonFailure => {
  expect(Result.isFailure(result)).toBe(true)
  return Result.isFailure(result) ? result.failure : (result.success as never)
}

describe('canonical hashing', () => {
  test('property: direct equality agrees with complete canonical bytes after deep key reordering', () => {
    const reorder = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reorder)
        : value !== null && typeof value === 'object'
          ? Object.fromEntries(
              Object.entries(value)
                .reverse()
                .map(([key, item]) => [key, reorder(item)]),
            )
          : value
    checkProperty(
      'canonical-json-direct-equality',
      fc.property(fc.jsonValue(), fc.jsonValue(), (left, right) => {
        const expected = (a: unknown, b: unknown) => {
          const x = canonicalJsonV1Result(a),
            y = canonicalJsonV1Result(b)
          return Result.isSuccess(x) && Result.isSuccess(y) && x.success === y.success
        }
        expect(canonicalJsonEqualV1(left, right)).toBe(expected(left, right))
        expect(canonicalJsonEqualV1(left, reorder(left))).toBe(expected(left, reorder(left)))
        expect(canonicalJsonEqualV1(left, left)).toBe(expected(left, left))
      }),
      2000,
    )
    expect(canonicalJsonEqualV1({ value: -0 }, { value: 0 })).toBe(true)
    expect(canonicalJsonEqualV1(Object.assign(Object.create(null), { a: 1 }), { a: 1 })).toBe(true)
  })

  test('direct equality rejects malformed self-identical values and preserves non-cyclic aliases', () => {
    let getterCalls = 0
    const accessor = Object.defineProperty({}, 'value', {
      enumerable: true,
      get() {
        getterCalls++
        return 1
      },
    })
    const hidden = Object.defineProperty({}, 'value', { value: 1 })
    const symbolic = { value: 1, [Symbol('hidden')]: 1 }
    const sparse: number[] = []
    sparse[1] = 1
    const custom = [1]
    Object.assign(custom, { extra: 1 })
    const cycle: { self?: unknown } = {}
    cycle.self = cycle
    for (const value of [
      accessor,
      hidden,
      symbolic,
      sparse,
      custom,
      cycle,
      undefined,
      NaN,
      Infinity,
      1n,
      Symbol('value'),
      () => 1,
      new Date(),
      '\ud800',
      { '\ud800': 1 },
    ])
      expect(canonicalJsonEqualV1(value, value)).toBe(false)
    expect(getterCalls).toBe(0)
    const shared = { value: 1 }
    expect(canonicalJsonEqualV1([shared, shared], [{ value: 1 }, { value: 1 }])).toBe(true)
  })

  test('direct equality defers proxy traps to the original complete serialization order', () => {
    let reads = 0
    const value = new Proxy(
      { value: 1 },
      {
        getOwnPropertyDescriptor(target, key) {
          const descriptor = Object.getOwnPropertyDescriptor(target, key)
          return descriptor === undefined ? undefined : { ...descriptor, value: ++reads }
        },
      },
    )
    expect(canonicalJsonEqualV1({ nested: value }, { nested: value })).toBe(false)
    expect(reads).toBe(2)
    const revoked = Proxy.revocable({}, {})
    revoked.revoke()
    expect(canonicalJsonEqualV1(revoked.proxy, {})).toBe(false)
  })
  test('preserves canonical bytes, UTF-16 key order, negative-zero normalization, and hash identity', () => {
    const value = {
      z: [null, true, false, -0, 1.25, 'é', '😀'],
      a: { '2': 2, '10': 1 },
    }
    const canonical = '{"a":{"10":1,"2":2},"z":[null,true,false,0,1.25,"é","😀"]}'
    const hash = 'eb5c6929cd35d9590df65fb9db0caf13177df754b1d99e17c8d58e30735486c9'

    expect(canonicalJsonV1Result(value)).toEqual(Result.succeed(canonical))
    expect(canonicalHashV1Result(value)).toEqual(Result.succeed(hash))
    expect(canonicalJsonWithHashV1Result(value)).toEqual(Result.succeed({ body: canonical, hash }))
    expect(Result.getOrThrow(canonicalHashV1Result({ b: 2, a: 1 }))).toBe(
      Result.getOrThrow(canonicalHashV1Result({ a: 1, b: 2 })),
    )
  })

  test('matches JSON scalar encoding at finite-number formatting boundaries', () => {
    const numbers = [
      0,
      -0,
      Number.MIN_VALUE,
      -Number.MIN_VALUE,
      Number.MAX_VALUE,
      -Number.MAX_VALUE,
      Number.MIN_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
      1e-7,
      1e-6,
      1e20,
      1e21,
      Math.PI,
    ]
    for (const value of numbers) {
      const body = JSON.stringify(value)
      expect(canonicalJsonWithHashV1Result(value)).toEqual(Result.succeed({ body, hash: sha256(body) }))
    }
  })

  test('preserves every JSON escape in values and keys alongside unescaped Unicode', () => {
    const values = [
      '',
      'ordinary evidence text / 2026-09-04T14:30:02.000Z',
      '"',
      '\\',
      'line\nbreak\tand\rreturn',
      'é e\u0301 😀 \u2028 \u2029 \ufeff',
      ...Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)),
    ]
    for (const value of values) {
      const input = { [value]: [value, value + ' tail'] }
      const body = JSON.stringify(input)
      expect(canonicalJsonWithHashV1Result(input)).toEqual(Result.succeed({ body, hash: sha256(body) }))
    }
  })

  test('property: scalar encoding stays byte-identical to JSON for finite numbers and well-formed Unicode', () => {
    checkProperty(
      'canonical-json-scalar-encoding',
      fc.property(
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        fc.fullUnicodeString({ maxLength: 80 }),
        fc.fullUnicodeString({ maxLength: 80 }),
        (number, key, value) => {
          const input = { [key]: [number, value] }
          const body = JSON.stringify(input)
          expect(canonicalJsonWithHashV1Result(input)).toEqual(Result.succeed({ body, hash: sha256(body) }))
        },
      ),
      2000,
    )
  })

  test('preserves valid Unicode exactly and rejects invalid value or key surrogates as data', () => {
    expect(canonicalJsonV1Result({ emoji: '\ud83d\ude00', composed: 'é', decomposed: 'e\u0301' })).toEqual(
      Result.succeed('{"composed":"é","decomposed":"é","emoji":"😀"}'),
    )
    expect(Result.getOrThrow(canonicalHashV1Result({ value: 'é' }))).not.toBe(
      Result.getOrThrow(canonicalHashV1Result({ value: 'e\u0301' })),
    )

    expect(failureOf(canonicalJsonV1Result({ invalid: '\ud800' }))).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$.invalid',
      reason: 'invalid-unicode-surrogate',
      actualType: 'string',
    })
    expect(failureOf(canonicalJsonV1Result({ invalid: '\udc00' }))).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$.invalid',
      reason: 'invalid-unicode-surrogate',
      actualType: 'string',
    })
    expect(failureOf(canonicalJsonV1Result({ ['\ud800']: true }))).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$',
      reason: 'invalid-unicode-key',
      actualType: 'string',
    })
  })

  test('rejects non-finite numbers and non-JSON values without throwing', () => {
    const cases = [
      [{ invalid: Number.NaN }, '$.invalid', 'non-finite-number', 'number'],
      [{ invalid: Number.POSITIVE_INFINITY }, '$.invalid', 'non-finite-number', 'number'],
      [{ invalid: Number.NEGATIVE_INFINITY }, '$.invalid', 'non-finite-number', 'number'],
      [{ missing: undefined }, '$.missing', 'non-json-type', 'undefined'],
      [{ invalid: 1n }, '$.invalid', 'non-json-type', 'bigint'],
      [{ invalid: Symbol('value') }, '$.invalid', 'non-json-type', 'symbol'],
      [{ invalid: () => null }, '$.invalid', 'non-json-type', 'function'],
    ] as const

    for (const [value, path, reason, actualType] of cases) {
      const run = () => canonicalJsonV1Result(value)
      expect(run).not.toThrow()
      expect(failureOf(run())).toEqual({
        _tag: 'CanonicalJsonFailure',
        path,
        reason,
        actualType,
      })
    }

    expect(renderCanonicalJsonFailure(failureOf(canonicalJsonV1Result({ invalid: Number.NaN })))).toBe(
      'non-finite-number at $.invalid (number)',
    )
  })

  test('rejects cycles while accepting repeated non-cyclic references', () => {
    const cyclicObject: Record<string, unknown> = {}
    cyclicObject['self'] = cyclicObject
    expect(failureOf(canonicalJsonV1Result(cyclicObject))).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$.self',
      reason: 'cycle',
      actualType: 'object',
    })

    const cyclicArray: unknown[] = []
    cyclicArray.push(cyclicArray)
    expect(failureOf(canonicalJsonV1Result(cyclicArray))).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$[0]',
      reason: 'cycle',
      actualType: 'array',
    })

    const shared = { value: 1 }
    expect(canonicalJsonV1Result({ left: shared, right: shared })).toEqual(
      Result.succeed('{"left":{"value":1},"right":{"value":1}}'),
    )
  })

  test('rejects sparse, custom, symbolic, and accessor arrays', () => {
    const sparse: unknown[] = []
    sparse.length = 1

    const enumerableCustom = [1]
    Object.defineProperty(enumerableCustom, 'custom', { enumerable: true, value: 2 })

    const hiddenCustom = [1]
    Object.defineProperty(hiddenCustom, 'custom', { enumerable: false, value: 2 })

    const symbolic = [1]
    Object.defineProperty(symbolic, Symbol('custom'), { enumerable: true, value: 2 })

    let getterCalls = 0
    const accessor = [1]
    Object.defineProperty(accessor, '0', {
      enumerable: true,
      get: () => {
        getterCalls += 1
        return 1
      },
    })

    for (const value of [sparse, enumerableCustom, hiddenCustom, symbolic]) {
      expect(failureOf(canonicalJsonV1Result(value))).toEqual({
        _tag: 'CanonicalJsonFailure',
        path: '$',
        reason: 'non-dense-array',
        actualType: 'array',
      })
    }
    expect(failureOf(canonicalJsonV1Result(accessor))).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$[0]',
      reason: 'non-data-property',
      actualType: 'array-property',
    })
    expect(getterCalls).toBe(0)
  })

  test('property: ordinary array encodings agree with transparent proxies using the original key-membership proof', () => {
    const proxyArrays = (value: unknown): unknown =>
      Array.isArray(value)
        ? new Proxy(value.map(proxyArrays), {})
        : value !== null && typeof value === 'object'
          ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, proxyArrays(child)]))
          : value
    checkProperty(
      'canonical-array-key-membership',
      fc.property(fc.array(fc.jsonValue(), { maxLength: 30 }), (value) => {
        expect(canonicalJsonV1Result(value)).toEqual(canonicalJsonV1Result(proxyArrays(value)))
        expect(canonicalHashV1Result(value)).toEqual(canonicalHashV1Result(proxyArrays(value)))
      }),
      1000,
    )
  })

  test('keeps dense subclass and inherited array data while rejecting every extra own key before element values', () => {
    class DenseArray extends Array<unknown> {}
    const subclass = new DenseArray(1, 2)
    const inherited = Object.assign(Object.create(Array.prototype), { inherited: true })
    const unusual = Object.setPrototypeOf([1, 2], inherited)
    for (const value of [subclass, unusual, Object.freeze([1, 2]), []])
      expect(canonicalJsonV1Result(value)).toEqual(Result.succeed(value.length === 0 ? '[]' : '[1,2]'))
    for (const key of ['extra', '01', '-0', '4294967295', Symbol('hidden')]) {
      const value = [NaN]
      Object.defineProperty(value, key, { value: 2, enumerable: false })
      expect(failureOf(canonicalJsonV1Result(value))).toEqual({
        _tag: 'CanonicalJsonFailure',
        path: '$',
        reason: 'non-dense-array',
        actualType: 'array',
      })
    }
  })

  test('retains changing proxy own-key lists rather than applying an ordinary-array cardinality proof', () => {
    for (const secondKeys of [['length'], ['00', 'length'], [Symbol('hidden'), 'length']]) {
      const trace: string[] = []
      let reads = 0
      const value = new Proxy([1], {
        get(target, key, receiver) {
          trace.push(`get:${String(key)}`)
          return Reflect.get(target, key, receiver)
        },
        ownKeys() {
          trace.push(`keys:${++reads}`)
          return reads === 1 ? ['0', 'length'] : secondKeys
        },
        getOwnPropertyDescriptor(target, key) {
          trace.push(`descriptor:${String(key)}`)
          return Reflect.getOwnPropertyDescriptor(target, key)
        },
      })
      const actual = canonicalJsonV1Result(value)
      if (secondKeys.length === 1) {
        expect(actual).toEqual(Result.succeed('[1]'))
        expect(trace).toEqual(['get:length', 'keys:1', 'descriptor:0', 'descriptor:length', 'keys:2', 'descriptor:0'])
      } else {
        expect(failureOf(actual)).toEqual({
          _tag: 'CanonicalJsonFailure',
          path: '$',
          reason: 'non-dense-array',
          actualType: 'array',
        })
        expect(trace).toEqual(['get:length', 'keys:1', 'descriptor:0', 'descriptor:length', 'keys:2'])
      }
    }
  })

  test('preserves revocation after proxy key capture and later mutations by nested proxies', () => {
    let reads = 0
    const revoked = Proxy.revocable([1], {
      ownKeys() {
        if (++reads === 2) revoked.revoke()
        return ['0', 'length']
      },
    })
    expect(failureOf(canonicalJsonV1Result(revoked.proxy))).toMatchObject({
      path: '$[0]',
      reason: 'introspection-failed',
      operation: 'property-descriptor',
      cause: expect.any(TypeError),
    })
    for (const mutation of ['hidden', 'symbol', 'delete'] as const) {
      const value: unknown[] = [undefined, 2]
      const child = new Proxy(
        { trigger: true },
        {
          getOwnPropertyDescriptor(target, key) {
            if (mutation === 'delete') Reflect.deleteProperty(value, '1')
            else Object.defineProperty(value, mutation === 'symbol' ? Symbol('late') : 'late', { value: true })
            return Reflect.getOwnPropertyDescriptor(target, key)
          },
        },
      )
      value[0] = child
      const actual = canonicalJsonV1Result(value)
      if (mutation === 'delete')
        expect(failureOf(actual)).toEqual({
          _tag: 'CanonicalJsonFailure',
          path: '$[1]',
          reason: 'non-data-property',
          actualType: 'array-property',
        })
      else expect(actual).toEqual(Result.succeed('[{"trigger":true},2]'))
    }
  })

  test('accepts plain data descriptors and rejects object accessors, hidden properties, symbols, and prototypes', () => {
    const data = Object.create(null) as Record<string, unknown>
    Object.defineProperty(data, 'value', {
      configurable: false,
      enumerable: true,
      writable: false,
      value: 1,
    })
    expect(canonicalJsonV1Result(data)).toEqual(Result.succeed('{"value":1}'))

    let getterCalls = 0
    const accessor = {}
    Object.defineProperty(accessor, 'value', {
      enumerable: true,
      get: () => {
        getterCalls += 1
        return 1
      },
    })
    expect(failureOf(canonicalJsonV1Result(accessor))).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$.value',
      reason: 'non-data-property',
      actualType: 'object-property',
    })
    expect(getterCalls).toBe(0)

    const hidden = {}
    Object.defineProperty(hidden, 'value', { enumerable: false, value: 1 })
    expect(failureOf(canonicalJsonV1Result(hidden))).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$.value',
      reason: 'non-data-property',
      actualType: 'object-property',
    })

    const symbolic = { value: 1 }
    Object.defineProperty(symbolic, Symbol('custom'), { enumerable: false, value: 2 })
    expect(failureOf(canonicalJsonV1Result(symbolic))).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$',
      reason: 'symbol-key',
      actualType: 'object',
    })

    expect(
      failureOf(canonicalJsonV1Result(DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00.000Z')))),
    ).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$',
      reason: 'non-plain-object',
      actualType: 'object',
    })
  })

  test('contains throwing reflection traps as fact-bearing Result failures', () => {
    const revoked = Proxy.revocable({}, {})
    revoked.revoke()
    const classify = () => canonicalJsonV1Result(revoked.proxy)
    expect(classify).not.toThrow()
    expect(failureOf(classify())).toMatchObject({
      _tag: 'CanonicalJsonFailure',
      path: '$',
      reason: 'introspection-failed',
      actualType: 'object',
      operation: 'array-classification',
      cause: expect.any(TypeError),
    })

    const ownKeysCause = new Error('own keys unavailable')
    const hostile = new Proxy(
      {},
      {
        ownKeys: () => {
          throw ownKeysCause
        },
      },
    )
    const ownKeysFailure = failureOf(canonicalJsonV1Result(hostile))
    expect(ownKeysFailure).toMatchObject({
      _tag: 'CanonicalJsonFailure',
      path: '$',
      reason: 'introspection-failed',
      actualType: 'object',
      operation: 'own-keys',
    })
    expect(ownKeysFailure.reason === 'introspection-failed' && ownKeysFailure.cause).toBe(ownKeysCause)
    expect(renderCanonicalJsonFailure(ownKeysFailure)).toBe('introspection-failed at $ (object; own-keys)')
  })

  test('keeps empty values and insertion-order permutations byte-identical', () => {
    const permutations = [{}, Object.fromEntries([]), Object.assign(Object.create(null), {})]
    for (const value of permutations) expect(canonicalJsonV1Result(value)).toEqual(Result.succeed('{}'))

    const first = { emptyArray: [], emptyObject: {}, nested: { z: 0, a: '' } }
    const second = { nested: { a: '', z: -0 }, emptyObject: {}, emptyArray: [] }
    expect(canonicalJsonV1Result(first)).toEqual(canonicalJsonV1Result(second))
    expect(canonicalHashV1Result(first)).toEqual(canonicalHashV1Result(second))
  })

  test('preserves mixed nested failure paths after completed siblings', () => {
    const hidden = Object.defineProperty({}, 'leaf', { enumerable: false, value: 1 })
    let getterCalls = 0
    const accessor = Object.defineProperty({}, 'leaf', {
      enumerable: true,
      get: () => {
        getterCalls += 1
        return 1
      },
    })
    const symbolic = { [Symbol('leaf')]: true }
    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    const sparse: unknown[] = []
    sparse.length = 1
    const base = '$.outer[1].0'
    const cases = [
      [{ okay: [1], ['z\ud800']: true }, base, 'invalid-unicode-key', 'string'],
      [hidden, `${base}.leaf`, 'non-data-property', 'object-property'],
      [accessor, `${base}.leaf`, 'non-data-property', 'object-property'],
      [symbolic, base, 'symbol-key', 'object'],
      [Object.create({ inherited: true }), base, 'non-plain-object', 'object'],
      [cyclic, `${base}.self`, 'cycle', 'object'],
      [sparse, base, 'non-dense-array', 'array'],
      [
        { 'key.with[brackets]': [{ value: Number.NaN }] },
        `${base}.key.with[brackets][0].value`,
        'non-finite-number',
        'number',
      ],
      [{ leaf: ['\ud800'] }, `${base}.leaf[0]`, 'invalid-unicode-surrogate', 'string'],
      [{ leaf: [undefined] }, `${base}.leaf[0]`, 'non-json-type', 'undefined'],
    ] as const
    for (const [value, path, reason, actualType] of cases) {
      const input = { outer: [{ completed: [{ okay: true }] }, { '0': value }] }
      expect(failureOf(canonicalJsonV1Result(input))).toEqual({
        _tag: 'CanonicalJsonFailure',
        path,
        reason,
        actualType,
      })
      expect(canonicalJsonV1Result({ outer: [{ okay: true }] })).toEqual(Result.succeed('{"outer":[{"okay":true}]}'))
    }
    expect(getterCalls).toBe(0)
  })

  test('retains the precise nested reflection operation, path and cause', () => {
    type IntrospectionFailure = Extract<CanonicalJsonFailure, { reason: 'introspection-failed' }>
    const cause = new Error('nested reflection unavailable')
    const fail = (): never => {
      throw cause
    }
    const check = (
      value: unknown,
      operation: IntrospectionFailure['operation'],
      actualType: IntrospectionFailure['actualType'],
      suffix = '',
    ) => {
      const failure = failureOf(canonicalJsonV1Result({ outer: [{ completed: {} }, { value }] }))
      expect(failure).toEqual({
        _tag: 'CanonicalJsonFailure',
        path: `$.outer[1].value${suffix}`,
        reason: 'introspection-failed',
        actualType,
        operation,
        cause,
      })
      expect(failure.reason === 'introspection-failed' && failure.cause).toBe(cause)
    }
    check(new Proxy({}, { getPrototypeOf: fail }), 'prototype', 'object')
    check(new Proxy({}, { ownKeys: fail }), 'own-keys', 'object')
    check(new Proxy({ leaf: true }, { getOwnPropertyDescriptor: fail }), 'property-descriptor', 'object', '.leaf')
    check(new Proxy([1], { get: fail }), 'array-length', 'array')
    check(new Proxy([1], { ownKeys: fail }), 'enumerable-own-keys', 'array')

    let ownKeysCalls = 0
    check(
      new Proxy([1], {
        ownKeys: (target) => {
          ownKeysCalls += 1
          return ownKeysCalls === 1 ? Reflect.ownKeys(target) : fail()
        },
      }),
      'own-keys',
      'array',
    )
    expect(ownKeysCalls).toBe(2)

    let descriptorCalls = 0
    check(
      new Proxy([1], {
        getOwnPropertyDescriptor: (target, key) => {
          if (key === '0') {
            descriptorCalls += 1
            if (descriptorCalls === 2) return fail()
          }
          return Object.getOwnPropertyDescriptor(target, key)
        },
      }),
      'property-descriptor',
      'array',
      '[0]',
    )
    expect(descriptorCalls).toBe(2)

    const revoked = Proxy.revocable({}, {})
    revoked.revoke()
    expect(failureOf(canonicalJsonV1Result({ outer: [revoked.proxy] }))).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$.outer[0]',
      reason: 'introspection-failed',
      actualType: 'object',
      operation: 'array-classification',
      cause: expect.any(TypeError),
    })
  })

  test('keeps reentrant serialization paths independent inside reflection traps', () => {
    const innerResults: Result.Result<string, CanonicalJsonFailure>[] = []
    const value = new Proxy(
      { leaf: Number.NaN },
      {
        getOwnPropertyDescriptor: (target, key) => {
          innerResults.push(canonicalJsonV1Result({ inner: [{ leaf: undefined }] }))
          innerResults.push(canonicalJsonV1Result({ ready: [true] }))
          return Object.getOwnPropertyDescriptor(target, key)
        },
      },
    )
    expect(failureOf(canonicalJsonV1Result({ outer: [value] }))).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$.outer[0].leaf',
      reason: 'non-finite-number',
      actualType: 'number',
    })
    expect(innerResults).toEqual([
      Result.fail({
        _tag: 'CanonicalJsonFailure',
        path: '$.inner[0].leaf',
        reason: 'non-json-type',
        actualType: 'undefined',
      }),
      Result.succeed('{"ready":[true]}'),
    ])
  })

  test('produces stable non-zero TigerBeetle identifiers', () => {
    expect(stableU128('run', 'event')).toBe(54953207663554066615626984220646087740n)
    expect(stableU128('run', 'event')).not.toBe(stableU128('run', 'other'))
    expect(stableU128('run', 'event')).toBeGreaterThan(0n)
    expect(stableU64('run')).toBe(6267951632907394021n)
    expect(stableU64('run')).toBeLessThan(1n << 64n)
  })

  test('preserves UTF-8 hashing and sliced binary input bytes', () => {
    expect(sha256('é😀\u0000')).toBe('8cf55c5c4856286bfebeedef3662d2f69ffcb06995ea7b996ea99f8c5c4efe47')
    expect(sha256('\ud800')).toBe('83d544ccc223c057d2bf80d3f2a32982c32c3c0db8e2674820da5064783fb097')
    expect(sha256(new Uint8Array([9, 0, 255, 128, 10, 9]).subarray(1, 5))).toBe(
      '6d6f7836f1e146dc0204afb5133dae52fdc05603d8ac2dc793b481b0e0829fd1',
    )
  })

  test('preserves identifier prefixes, leading zero bytes, and empty or delimited parts', () => {
    const cases = [
      [[], 302652579918965577886386472538583578916n, 11167788843400149284n],
      [['', 'run', ''], 203297556630472807729896709296947795744n, 13529013134131533600n],
      [['\u0000', 'é', '😀'], 167810443443146597784475889661378185084n, 15443342425121769340n],
      [['run', 'a\u001fb'], 283080920921371137441733279798744778907n, 2468675853728024731n],
      [['leading-zero-182'], 1138895197157255809016834109682278535n, 1646656519654924423n],
    ] as const
    for (const [parts, u128, u64] of cases) {
      expect(stableU128(...parts)).toBe(u128)
      expect(stableU64(...parts)).toBe(u64)
    }
  })

  test('frozen-evidence canonical fast path matches full serialization and still rejects invalid frozen values', () => {
    const valid = freezeEvidence({ z: [1, { b: 'ok', a: true }], a: 'hello' })
    const expectedJson = '{"a":"hello","z":[1,{"a":true,"b":"ok"}]}'
    const expectedHash = sha256(expectedJson)
    expect(canonicalHashV1Result(valid)).toEqual(Result.succeed(expectedHash))
    expect(canonicalHashV1Result(valid)).toEqual(Result.succeed(expectedHash))
    expect(canonicalJsonV1Result(valid)).toEqual(Result.succeed(expectedJson))
    expect(canonicalJsonWithHashV1Result(valid)).toEqual(Result.succeed({ body: expectedJson, hash: expectedHash }))
    expect(canonicalJsonEqualV1(valid, valid)).toBe(true)

    const frozenNaN = freezeEvidence({ nested: { value: Number.NaN } })
    const frozenSymbol = freezeEvidence({ value: 1, [Symbol('secret')]: 2 })
    const frozenHidden = freezeEvidence(Object.defineProperty({ visible: 1 }, 'hidden', { value: 2 }))
    const frozenGetter = freezeEvidence(
      Object.defineProperty({}, 'value', {
        enumerable: true,
        get() {
          throw new Error('getter must not run')
        },
      }),
    )
    for (const bad of [frozenNaN, frozenSymbol, frozenHidden, frozenGetter]) {
      expect(Result.isFailure(canonicalHashV1Result(bad))).toBe(true)
      expect(Result.isFailure(canonicalJsonV1Result(bad))).toBe(true)
      expect(canonicalJsonEqualV1(bad, bad)).toBe(false)
    }
  })

  test('property: matches naive reference canonical JSON and SHA-256 across unfrozen, frozen, and wrapped row arrays', () => {
    const referenceCanonicalJsonV1 = (value: unknown): string => {
      if (value === null) return 'null'
      if (typeof value === 'string') return JSON.stringify(value)
      if (typeof value === 'boolean') return value ? 'true' : 'false'
      if (typeof value === 'number') return String(value)
      if (Array.isArray(value)) return `[${value.map(referenceCanonicalJsonV1).join(',')}]`
      const record = value as Record<string, unknown>
      const keys = Object.keys(record).sort()
      return `{${keys.map((key) => `${JSON.stringify(key)}:${referenceCanonicalJsonV1(record[key])}`).join(',')}}`
    }
    const rowArbitrary = fc.record({
      symbol: fc.constantFrom('NVDA', 'AAPL', 'MSFT', 'META'),
      event_at: fc.constant('2026-12-18T14:35:00.123456Z'),
      bid_price: fc.double({ min: 1, max: 1000, noNaN: true, noDefaultInfinity: true }),
      ask_price: fc.double({ min: 1, max: 1000, noNaN: true, noDefaultInfinity: true }),
      bid_size: fc.integer({ min: 0, max: 10_000 }),
      note: fc.fullUnicodeString({ maxLength: 16 }),
    })

    checkProperty(
      'canonical-reference-parity-jsonvalue',
      fc.property(fc.jsonValue(), (value) => {
        const expectedBody = referenceCanonicalJsonV1(value)
        const expectedHash = sha256(expectedBody)
        expect(canonicalJsonV1Result(value)).toEqual(Result.succeed(expectedBody))
        expect(canonicalHashV1Result(value)).toEqual(Result.succeed(expectedHash))
        expect(canonicalJsonWithHashV1Result(value)).toEqual(Result.succeed({ body: expectedBody, hash: expectedHash }))
        const frozen = freezeEvidence(structuredClone(value))
        expect(canonicalJsonV1Result(frozen)).toEqual(Result.succeed(expectedBody))
        expect(canonicalHashV1Result(frozen)).toEqual(Result.succeed(expectedHash))
        expect(canonicalJsonWithHashV1Result(frozen)).toEqual(
          Result.succeed({ body: expectedBody, hash: expectedHash }),
        )
      }),
      500,
    )

    checkProperty(
      'canonical-reference-parity-row-arrays',
      fc.property(fc.array(rowArbitrary, { minLength: 0, maxLength: 64 }), (rows) => {
        const expectedRowsBody = referenceCanonicalJsonV1(rows)
        const expectedRowsHash = sha256(expectedRowsBody)
        expect(canonicalJsonV1Result(rows)).toEqual(Result.succeed(expectedRowsBody))
        expect(canonicalHashV1Result(rows)).toEqual(Result.succeed(expectedRowsHash))
        expect(canonicalJsonWithHashV1Result(rows)).toEqual(
          Result.succeed({ body: expectedRowsBody, hash: expectedRowsHash }),
        )
        const frozenRows = freezeEvidence(structuredClone(rows))
        expect(canonicalHashV1Result(frozenRows)).toEqual(Result.succeed(expectedRowsHash))
        const wrapped = { z: frozenRows, a: 'outer' }
        const expectedWrappedBody = referenceCanonicalJsonV1(wrapped)
        const expectedWrappedHash = sha256(expectedWrappedBody)
        expect(canonicalHashV1Result(wrapped)).toEqual(Result.succeed(expectedWrappedHash))
        expect(canonicalJsonV1Result(wrapped)).toEqual(Result.succeed(expectedWrappedBody))
        expect(canonicalJsonWithHashV1Result(wrapped)).toEqual(
          Result.succeed({ body: expectedWrappedBody, hash: expectedWrappedHash }),
        )
      }),
      200,
    )
  })

  test('never caches mutable or shallowly frozen graphs and observes subsequent mutations', () => {
    const mutableRows = Array.from({ length: 24 }, (_, index) => ({ symbol: 'NVDA', price: 100 + index }))
    const mutableFirst = Result.getOrThrow(canonicalHashV1Result(mutableRows))
    mutableRows[0]!.price = 999
    const mutableSecond = Result.getOrThrow(canonicalHashV1Result(mutableRows))
    expect(mutableSecond).not.toBe(mutableFirst)
    expect(mutableSecond).toBe(sha256(Result.getOrThrow(canonicalJsonV1Result(mutableRows))))

    const shallowFrozen = Object.freeze({
      rows: Array.from({ length: 24 }, (_, index) => ({ symbol: 'AAPL', size: index + 1 })),
    })
    const shallowFirst = Result.getOrThrow(canonicalHashV1Result(shallowFrozen))
    shallowFrozen.rows[5]!.size = 12_345
    const shallowSecond = Result.getOrThrow(canonicalHashV1Result(shallowFrozen))
    expect(shallowSecond).not.toBe(shallowFirst)
    expect(shallowSecond).toBe(sha256(Result.getOrThrow(canonicalJsonV1Result(shallowFrozen))))
  })

  test('preserves key validation failure ordering even after warming the key-shape cache', () => {
    // Warm the key-shape cache with a valid object sharing the exact key order.
    expect(canonicalJsonV1Result({ a: 1, z: true })).toEqual(Result.succeed('{"a":1,"z":true}'))
    expect(failureOf(canonicalJsonV1Result({ a: Number.NaN, ['z\ud800']: true }))).toEqual({
      _tag: 'CanonicalJsonFailure',
      path: '$.a',
      reason: 'non-finite-number',
      actualType: 'number',
    })
  })

  test('canonicalJsonEqualV1 fast path matches shared and distinct frozen arrays of length >= 16', () => {
    const makeRows = (offset: number) =>
      Array.from({ length: 32 }, (_, index) => ({
        symbol: 'NVDA',
        source_offset: String(10_000 + index + offset),
        bid_price: 135.25 + index * 0.01,
        ask_price: 135.27 + index * 0.01,
      }))
    const frozenA = freezeEvidence(makeRows(0))
    const frozenB = freezeEvidence(makeRows(0))
    const frozenC = freezeEvidence(makeRows(1))
    // Populate verifiedFrozenCanonical and frozenCanonicalBytes on all three.
    expect(Result.isSuccess(canonicalHashV1Result(frozenA))).toBe(true)
    expect(Result.isSuccess(canonicalHashV1Result(frozenB))).toBe(true)
    expect(Result.isSuccess(canonicalHashV1Result(frozenC))).toBe(true)
    expect(canonicalJsonEqualV1(frozenA, frozenA)).toBe(true)
    expect(canonicalJsonEqualV1(frozenA, frozenB)).toBe(true)
    expect(canonicalJsonEqualV1(frozenA, frozenC)).toBe(false)
    expect(canonicalJsonEqualV1({ rows: frozenA }, { rows: frozenB })).toBe(true)
    expect(canonicalJsonEqualV1({ rows: frozenA }, { rows: frozenC })).toBe(false)
  })

  test('canonicalJsonWithHashV1Result preserves valid uncorrupted JSON across multi-chunk payloads (>200 KB)', () => {
    const rows = Array.from({ length: 1_500 }, (_, index) => ({
      symbol: 'NVDA',
      event_at: '2026-12-18T14:35:00.123456Z',
      source_offset: String(100_000 + index),
      bid_price: 135.25 + (index % 50) * 0.01,
      ask_price: 135.27 + (index % 50) * 0.01,
      note: 'chunk-boundary-check-é-🚀',
    }))
    for (const candidate of [{ rows }, { outer: freezeEvidence(rows), tail: 'ok' }]) {
      const { body, hash } = Result.getOrThrow(canonicalJsonWithHashV1Result(candidate))
      expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(200_000)
      expect(JSON.parse(body)).toEqual(candidate)
      expect(body).toBe(Result.getOrThrow(canonicalJsonV1Result(candidate)))
      expect(hash).toBe(sha256(body))
      expect(hash).toBe(Result.getOrThrow(canonicalHashV1Result(candidate)))
    }
  })

  test('canonicalUtf8BytesV1Result returns defensive copies and attachVerifiedFrozenCanonicalBytes enforces immutability and digest parity', () => {
    const frozen = freezeEvidence({ symbol: 'NVDA', price: 135.25, nested: { ok: true } })
    const expectedHash = Result.getOrThrow(canonicalHashV1Result(frozen))
    const firstBytes = Result.getOrThrow(canonicalUtf8BytesV1Result(frozen))
    const expectedBytes = Uint8Array.from(firstBytes)

    // Mutating returned bytes must not corrupt cached bytes or subsequent hashes.
    firstBytes[0] = firstBytes[0]! ^ 0xff
    const secondBytes = Result.getOrThrow(canonicalUtf8BytesV1Result(frozen))
    expect(secondBytes).toEqual(expectedBytes)
    expect(sha256(secondBytes)).toBe(expectedHash)
    expect(Result.getOrThrow(canonicalHashV1Result(frozen))).toBe(expectedHash)

    // Unfrozen objects and proxies are rejected.
    expect(attachVerifiedFrozenCanonicalBytes({ a: 1 }, expectedBytes, expectedHash)).toBe(false)
    expect(
      attachVerifiedFrozenCanonicalBytes(new Proxy(freezeEvidence({ a: 1 }), {}), expectedBytes, expectedHash),
    ).toBe(false)

    // Digest mismatch is rejected at the hash boundary.
    const target = freezeEvidence({ symbol: 'NVDA', price: 135.25, nested: { ok: true } })
    expect(attachVerifiedFrozenCanonicalBytes(target, expectedBytes, '0'.repeat(64))).toBe(false)

    // Mutating caller buffer after successful attach must not corrupt cached bytes.
    const callerBuffer = Uint8Array.from(expectedBytes)
    expect(attachVerifiedFrozenCanonicalBytes(target, callerBuffer, expectedHash)).toBe(true)
    callerBuffer[0] = callerBuffer[0]! ^ 0xff
    expect(Result.getOrThrow(canonicalUtf8BytesV1Result(target))).toEqual(expectedBytes)
    expect(Result.getOrThrow(canonicalHashV1Result(target))).toBe(expectedHash)
  })

  test('large broker order batches yield to pending work before serialization completes', async () => {
    const orders = Array.from({ length: 600 }, (_, sequence) => ({ sequence }))
    let heartbeat = false
    const scheduled = setImmediate(() => {
      heartbeat = true
    })
    try {
      const serialized = await Effect.runPromise(canonicalJsonWithHashV1Effect({ orders }))
      expect(heartbeat).toBe(true)
      expect(serialized.body).toBe(JSON.stringify({ orders }))
    } finally {
      clearImmediate(scheduled)
    }
  })

  test('chunked Effect hash and canonical JSON match sync results across large arrays, surrogate boundaries, and failures', async () => {
    const largeRows = Array.from({ length: 600 }, (_, index) => ({
      z: index,
      a: `order-${index}-é`,
      nested: { b: true, a: index * 10 },
    }))
    for (const candidate of [
      { rows: largeRows, tag: 'unfrozen' },
      freezeEvidence({ rows: largeRows, tag: 'frozen' }),
    ]) {
      const sync = Result.getOrThrow(canonicalJsonWithHashV1Result(candidate))
      const asyncJson = await Effect.runPromise(canonicalJsonWithHashV1Effect(candidate))
      const asyncHash = await Effect.runPromise(canonicalHashV1Effect(candidate))
      expect(asyncJson.body).toBe(sync.body)
      expect(asyncJson.hash).toBe(sync.hash)
      expect(asyncJson.byteLength).toBe(Buffer.byteLength(sync.body, 'utf8'))
      expect(asyncHash).toBe(sync.hash)
    }

    // Place a UTF-16 surrogate pair directly straddling the 262,144-char chunk boundary.
    const boundaryText = `${'a'.repeat(262_143)}\ud83d\ude00${'b'.repeat(40_000)}`
    expect(await Effect.runPromise(sha256Effect(boundaryText))).toBe(sha256(boundaryText))

    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    const withGetter = Object.defineProperty({}, 'x', { enumerable: true, get: () => 1 })
    const sparse = Array.from({ length: 300 }, (_, i) => i)
    Reflect.deleteProperty(sparse, 290)

    const validProxy = new Proxy({ b: 2, a: 1 }, {})
    expect((await Effect.runPromise(canonicalJsonWithHashV1Effect(validProxy))).body).toBe(
      Result.getOrThrow(canonicalJsonWithHashV1Result(validProxy)).body,
    )

    const throwingProxy = new Proxy(
      { a: 1 },
      {
        getOwnPropertyDescriptor() {
          throw new Error('trap')
        },
      },
    )

    for (const invalid of [
      { rows: [...largeRows, { bad: Number.NaN }] },
      { bad: '\ud800' },
      cyclic,
      withGetter,
      { sparse },
      throwingProxy,
    ]) {
      const syncRes = canonicalJsonWithHashV1Result(invalid)
      const asyncJsonRes = await Effect.runPromise(canonicalJsonWithHashV1Effect(invalid).pipe(Effect.result))
      const asyncHashRes = await Effect.runPromise(canonicalHashV1Effect(invalid).pipe(Effect.result))
      expect(failureOf(asyncJsonRes)).toEqual(failureOf(syncRes))
      expect(failureOf(asyncHashRes)).toEqual(failureOf(canonicalHashV1Result(invalid)))
    }
  })
})
