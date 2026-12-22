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

  test('blocks reflective constructor access, prototype spoofing, and public envelope method sabotage', () => {
    const slot = createInternalSlot<{ readonly token: string }>('bayn.test.unforgeable')
    const flag = createInternalFlag('bayn.test.unforgeableFlag')
    const legit = { id: 'real' }
    slot.attach(legit, { token: 'secret' })
    flag.mark(legit)

    const [slotSym, flagSym] = Object.getOwnPropertySymbols(legit)
    expect(slotSym).toBeDefined()
    expect(flagSym).toBeDefined()

    const slotEnv = Object.getOwnPropertyDescriptor(legit, slotSym!)!.value as Record<string, unknown>
    const flagEnv = Object.getOwnPropertyDescriptor(legit, flagSym!)!.value as Record<string, unknown>

    // Neither constructor nor prototype methods are exposed on the attached envelope.
    expect(slotEnv.constructor).toBeUndefined()
    expect(flagEnv.constructor).toBeUndefined()
    expect(Object.getOwnPropertyNames(slotEnv)).toEqual([])
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(slotEnv))).toEqual(['constructor'])
    expect(Object.isFrozen(slotEnv)).toBe(true)
    expect(Object.isFrozen(Object.getPrototypeOf(slotEnv))).toBe(true)
    expect(Object.isFrozen(Object.getPrototypeOf(Object.getPrototypeOf(slotEnv)))).toBe(true)
    expect('read' in slotEnv).toBe(false)
    expect('clear' in slotEnv).toBe(false)
    expect('has' in slotEnv).toBe(false)

    // Object.create(proto) spoofing cannot forge either slot membership or canonical envelope check.
    const forgedObj = { id: 'forged' }
    const spoofedEnv = Object.create(Object.getPrototypeOf(flagEnv))
    Object.defineProperty(forgedObj, flagSym!, { value: spoofedEnv, enumerable: false })
    expect(flag.has(forgedObj)).toBe(false)
    expect(hasOnlyInternalNonEnumerableDataSymbols(forgedObj)).toBe(false)
    expect(Result.isFailure(canonicalJsonV1Result(forgedObj))).toBe(true)

    // Legitimate owner remains intact.
    expect(slot.get(legit)).toEqual({ token: 'secret' })
    expect(flag.has(legit)).toBe(true)
  })
})
