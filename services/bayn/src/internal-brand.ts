import { types } from 'node:util'

const registeredBrandSymbols = new Set<symbol>()

abstract class InternalBrandEnvelope {}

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
    descriptor.value instanceof InternalBrandEnvelope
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
 * - Cannot be forged or transplanted even if the symbol is discovered via `Object.getOwnPropertySymbols`.
 */
export const createInternalSlot = <T>(description: string): InternalSlot<T> => {
  const sym = Symbol(description)
  registeredBrandSymbols.add(sym)

  class SlotEnvelope extends InternalBrandEnvelope {
    readonly #owner: BrandTarget
    #value: T | undefined
    #active = true

    constructor(owner: BrandTarget, value: T) {
      super()
      this.#owner = owner
      this.#value = value
      Object.freeze(this)
    }

    read(target: BrandTarget): T | undefined {
      return this.#active && this.#owner === target ? this.#value : undefined
    }

    has(target: BrandTarget): boolean {
      return this.#active && this.#owner === target
    }

    clear(target: BrandTarget): void {
      if (this.#owner === target) {
        this.#active = false
        this.#value = undefined
      }
    }
  }

  const readEnvelope = (target: unknown): SlotEnvelope | undefined => {
    if (!isBrandableTarget(target) || types.isProxy(target)) return undefined
    const descriptor = Object.getOwnPropertyDescriptor(target, sym)
    if (descriptor === undefined || descriptor.enumerable !== false || !('value' in descriptor)) return undefined
    return descriptor.value instanceof SlotEnvelope ? descriptor.value : undefined
  }

  const attach = <O extends BrandTarget>(target: O, value: T): O => {
    if (types.isProxy(target)) {
      throw new TypeError(`Cannot attach internal slot ${description} to a Proxy target`)
    }
    const existing = readEnvelope(target)
    if (existing !== undefined && existing.has(target)) {
      if (Object.is(existing.read(target), value)) return target
      throw new TypeError(`Internal slot ${description} is already attached to target with a different value`)
    }
    if (Object.isFrozen(target) || !Object.isExtensible(target)) {
      throw new TypeError(`Cannot attach internal slot ${description} to a non-extensible target`)
    }
    const envelope = new SlotEnvelope(target, value)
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
    return readEnvelope(target)?.read(target)
  }

  const has = (target: unknown): boolean => {
    if (!isBrandableTarget(target)) return false
    return readEnvelope(target)?.has(target) === true
  }

  const clear = (target: unknown): void => {
    if (!isBrandableTarget(target)) return
    readEnvelope(target)?.clear(target)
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
