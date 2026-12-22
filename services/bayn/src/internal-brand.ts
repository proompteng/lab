import { types } from 'node:util'

const registeredBrandSymbols = new Set<symbol>()
const envelopeSecret = Symbol('bayn.internalBrandEnvelopeSecret')

abstract class InternalBrandEnvelope {
  readonly #isInternalEnvelope = true

  constructor(secret: symbol) {
    if (secret !== envelopeSecret) {
      throw new TypeError('InternalBrandEnvelope cannot be constructed reflectively')
    }
  }

  static isEnvelope(value: unknown): value is InternalBrandEnvelope {
    return (
      typeof value === 'object' &&
      value !== null &&
      !types.isProxy(value) &&
      #isInternalEnvelope in value &&
      value.#isInternalEnvelope
    )
  }
}

Object.defineProperty(InternalBrandEnvelope.prototype, 'constructor', {
  value: undefined,
  enumerable: false,
  writable: false,
  configurable: false,
})
Object.freeze(InternalBrandEnvelope.prototype)

type BrandTarget = object | ((...args: never[]) => unknown)

const isBrandableTarget = (value: unknown): value is BrandTarget =>
  (typeof value === 'object' && value !== null) || typeof value === 'function'

export const isInternalBrandSymbol = (key: PropertyKey): key is symbol =>
  typeof key === 'symbol' && registeredBrandSymbols.has(key)

export const isInternalBrandDescriptor = (value: object, sym: symbol): boolean => {
  if (!registeredBrandSymbols.has(sym)) return false
  const descriptor = Object.getOwnPropertyDescriptor(value, sym)
  return (
    descriptor !== undefined &&
    descriptor.enumerable === false &&
    'value' in descriptor &&
    InternalBrandEnvelope.isEnvelope(descriptor.value)
  )
}

export const hasOnlyInternalNonEnumerableDataSymbols = (value: object): boolean => {
  const symbols = Object.getOwnPropertySymbols(value)
  if (symbols.length === 0) return true
  for (let index = 0; index < symbols.length; index++) {
    const sym = symbols[index]
    if (sym === undefined || !isInternalBrandDescriptor(value, sym)) return false
  }
  return true
}

export interface InternalSlot<T> {
  readonly attach: <O extends BrandTarget>(target: O, value: T) => O
  readonly get: (target: unknown) => T | undefined
  readonly has: (target: unknown) => boolean
  readonly clear: (target: unknown) => void
}

/**
 * Creates a non-forgeable, non-enumerable own-symbol metadata slot bound to the exact
 * target object identity via private fields inside a closure-private frozen envelope.
 *
 * - Not copied by `{ ...target }`, `Object.assign`, `structuredClone`, or `JSON.stringify`.
 * - Not inherited via `Object.create(target)` and rejected on `Proxy` wrappers.
 * - Cannot be forged, transplanted, cleared, read, or reflectively constructed via
 *   `Object.getOwnPropertySymbols` / `envelope.constructor` / `Object.create(proto)`.
 */
export const createInternalSlot = <T>(description: string): InternalSlot<T> => {
  const sym = Symbol(description)
  const mintSecret = Symbol(`${description}.mint`)
  registeredBrandSymbols.add(sym)

  class SlotEnvelope extends InternalBrandEnvelope {
    readonly #owner: BrandTarget
    #value: T | undefined
    #active = true

    constructor(secret: symbol, owner: BrandTarget, value: T) {
      if (secret !== mintSecret) {
        throw new TypeError(`Internal slot ${description} cannot be constructed reflectively`)
      }
      super(envelopeSecret)
      this.#owner = owner
      this.#value = value
      Object.freeze(this)
    }

    static read(candidate: unknown, target: BrandTarget): T | undefined {
      if (typeof candidate !== 'object' || candidate === null || types.isProxy(candidate) || !(#owner in candidate)) {
        return undefined
      }
      return candidate.#active && candidate.#owner === target ? candidate.#value : undefined
    }

    static has(candidate: unknown, target: BrandTarget): boolean {
      if (typeof candidate !== 'object' || candidate === null || types.isProxy(candidate) || !(#owner in candidate)) {
        return false
      }
      return candidate.#active && candidate.#owner === target
    }

    static clear(candidate: unknown, target: BrandTarget): void {
      if (typeof candidate !== 'object' || candidate === null || types.isProxy(candidate) || !(#owner in candidate)) {
        return
      }
      if (candidate.#owner === target) {
        candidate.#active = false
        candidate.#value = undefined
      }
    }
  }

  Object.defineProperty(SlotEnvelope.prototype, 'constructor', {
    value: undefined,
    enumerable: false,
    writable: false,
    configurable: false,
  })
  Object.freeze(SlotEnvelope.prototype)

  const readDescriptorValue = (target: unknown): unknown => {
    if (!isBrandableTarget(target) || types.isProxy(target)) return undefined
    const descriptor = Object.getOwnPropertyDescriptor(target, sym)
    if (descriptor === undefined || descriptor.enumerable !== false || !('value' in descriptor)) return undefined
    return descriptor.value
  }

  const attach = <O extends BrandTarget>(target: O, value: T): O => {
    if (types.isProxy(target)) {
      throw new TypeError(`Cannot attach internal slot ${description} to a Proxy target`)
    }
    const existing = readDescriptorValue(target)
    if (SlotEnvelope.has(existing, target)) {
      if (Object.is(SlotEnvelope.read(existing, target), value)) return target
      throw new TypeError(`Internal slot ${description} is already attached to target with a different value`)
    }
    if (Object.isFrozen(target) || !Object.isExtensible(target)) {
      throw new TypeError(`Cannot attach internal slot ${description} to a non-extensible target`)
    }
    const envelope = new SlotEnvelope(mintSecret, target, value)
    Object.defineProperty(target, sym, {
      value: envelope,
      enumerable: false,
      configurable: false,
      writable: false,
    })
    return target
  }

  const get = (target: unknown): T | undefined => {
    if (!isBrandableTarget(target)) return undefined
    return SlotEnvelope.read(readDescriptorValue(target), target)
  }

  const has = (target: unknown): boolean => {
    if (!isBrandableTarget(target)) return false
    return SlotEnvelope.has(readDescriptorValue(target), target)
  }

  const clear = (target: unknown): void => {
    if (!isBrandableTarget(target)) return
    SlotEnvelope.clear(readDescriptorValue(target), target)
  }

  return { attach, get, has, clear }
}

export interface InternalFlag {
  readonly mark: <O extends BrandTarget>(target: O) => O
  readonly has: (target: unknown) => boolean
}

/** Creates a non-forgeable capability mark backed by a non-enumerable private own symbol. */
export const createInternalFlag = (description: string): InternalFlag => {
  const slot = createInternalSlot<true>(description)
  return {
    mark: (target) => slot.attach(target, true),
    has: (target) => slot.has(target),
  }
}
