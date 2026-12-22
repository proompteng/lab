import { describe, expect, test } from 'bun:test'
import { isDeepStrictEqual } from 'node:util'

import { Result } from 'effect'

import { canonicalHashV1Result, canonicalJsonEqualV1, canonicalJsonV1Result } from './hash'
import { freezeEvidence } from './immutable-evidence'
import { createInternalFlag, createInternalSlot, hasOnlyInternalNonEnumerableDataSymbols } from './internal-brand'

describe('internal-brand non-enumerable slots and flags', () => {
  test('attaches non-forgeable metadata invisible to JSON, Object.keys, spread, clone, and canonical hashing', () => {
    const slot = createInternalSlot<{ readonly secret: string }>('bayn.test.slot')
    const flag = createInternalFlag('bayn.test.flag')

    const plain = { a: 1, b: 'ok' }
    const tagged = { a: 1, b: 'ok' }
    slot.attach(tagged, { secret: 'verified' })
    flag.mark(tagged)
    freezeEvidence(tagged)

    expect(slot.get(tagged)).toEqual({ secret: 'verified' })
    expect(flag.has(tagged)).toBe(true)
    expect(Object.keys(tagged)).toEqual(['a', 'b'])
    expect(JSON.stringify(tagged)).toBe(JSON.stringify(plain))
    expect(isDeepStrictEqual(tagged, plain)).toBe(true)
    expect(tagged).toEqual(plain)
    expect(canonicalJsonV1Result(tagged)).toEqual(canonicalJsonV1Result(plain))
    expect(canonicalHashV1Result(tagged)).toEqual(canonicalHashV1Result(plain))
    expect(canonicalJsonEqualV1(tagged, plain)).toBe(true)
    expect(hasOnlyInternalNonEnumerableDataSymbols(tagged)).toBe(true)

    // Plain object spread, Object.assign, structuredClone, prototype inheritance, and Proxy cannot forge ownership.
    const spread = { ...tagged }
    expect(slot.get(spread)).toBeUndefined()
    expect(flag.has(spread)).toBe(false)

    const assigned = Object.assign({}, tagged)
    expect(slot.get(assigned)).toBeUndefined()
    expect(flag.has(assigned)).toBe(false)

    const cloned = structuredClone(tagged)
    expect(slot.get(cloned)).toBeUndefined()
    expect(flag.has(cloned)).toBe(false)

    const child = Object.create(tagged) as Record<string, unknown>
    expect(slot.get(child)).toBeUndefined()
    expect(flag.has(child)).toBe(false)

    const proxied = new Proxy(tagged, {})
    expect(slot.get(proxied)).toBeUndefined()
    expect(flag.has(proxied)).toBe(false)

    // Even transplanting the discovered symbol + envelope onto another object fails the owner check.
    const discovered = Object.getOwnPropertySymbols(tagged)
    expect(discovered.length).toBe(2)
    const transplanted = { a: 1, b: 'ok' }
    for (const sym of discovered) {
      const desc = Object.getOwnPropertyDescriptor(tagged, sym)!
      Object.defineProperty(transplanted, sym, desc)
    }
    expect(slot.get(transplanted)).toBeUndefined()
    expect(flag.has(transplanted)).toBe(false)

    // Forging a raw value under a discovered internal symbol is rejected by canonical JSON and slot readers.
    const forged = { a: 1 }
    Object.defineProperty(forged, discovered[0]!, { value: { secret: 'fake' }, enumerable: false })
    expect(slot.get(forged)).toBeUndefined()
    expect(Result.isFailure(canonicalJsonV1Result(forged))).toBe(true)
  })

  test('supports function targets, clearing, and rejects attaching to frozen or proxy objects', () => {
    const fnSlot = createInternalSlot<string>('bayn.test.fnSlot')
    const fn = () => 42
    fnSlot.attach(fn, 'meta')
    expect(fnSlot.get(fn)).toBe('meta')
    fnSlot.clear(fn)
    expect(fnSlot.get(fn)).toBeUndefined()
    expect(fnSlot.has(fn)).toBe(false)

    const frozen = Object.freeze({ x: 1 })
    expect(() => fnSlot.attach(frozen, 'nope')).toThrow(TypeError)

    const proxy = new Proxy({ x: 1 }, {})
    expect(() => fnSlot.attach(proxy, 'nope')).toThrow(TypeError)
  })
})
