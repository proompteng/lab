import { types } from 'node:util'

// Memoization tracker for already-frozen object graphs (cannot attach own properties post-freeze).
const frozen = new WeakSet<object>()

export const isFrozenEvidence = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && frozen.has(value)

export const registerVerifiedFrozenEvidence = (value: object): void => {
  if (!types.isProxy(value) && Object.isFrozen(value)) {
    frozen.add(value)
  }
}

/** Freeze a non-proxy object already validated by the caller and register it in the frozen-evidence WeakSet. */
export const freezeAndRegisterNonProxyEvidence = (value: object): void => {
  Object.freeze(value)
  if (Object.isFrozen(value)) frozen.add(value)
}

export const freezeEvidence = <A>(value: A): A => {
  if (typeof value === 'object' && value !== null && !frozen.has(value)) {
    if (types.isProxy(value)) return value
    let allFrozen = true
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (descriptor === undefined || !('value' in descriptor)) {
        allFrozen = false
        continue
      }
      freezeEvidence(descriptor.value)
      if (typeof descriptor.value === 'object' && descriptor.value !== null && !frozen.has(descriptor.value)) {
        allFrozen = false
      }
    }
    if (allFrozen) {
      Object.freeze(value)
      if (Object.isFrozen(value)) frozen.add(value)
    }
  }
  return value
}
