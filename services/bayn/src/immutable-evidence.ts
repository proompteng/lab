import { types } from 'node:util'
import { Effect } from 'effect'

import { yieldToEventLoop } from './event-loop-yield'

// Memoization tracker for already-frozen object graphs (cannot attach own properties post-freeze).
const frozen = new WeakSet<object>()

export const isFrozenEvidence = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && frozen.has(value)

// Only called for non-proxy nodes whose children have all been registered.
const registerFrozen = (value: object): boolean => {
  if (!Object.isFrozen(value)) return false
  frozen.add(value)
  return true
}

const materializationChunkSize = 256

// Fast path for schema-validated JSON records and dense arrays. An untrusted
// descendant prevents its ancestors from entering the evidence cache.
export const freezeMaterialization = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null) return true
  if (frozen.has(value)) return true
  if (types.isProxy(value)) return false
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      if (!freezeMaterialization(value[index])) return false
    }
  } else {
    const record = value as Record<string, unknown>
    for (const key in record) {
      if (Object.hasOwn(record, key) && !freezeMaterialization(record[key])) return false
    }
  }
  return registerFrozen(Object.freeze(value))
}

const freezeChunks = (value: object): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (frozen.has(value)) return true
    if (types.isProxy(value)) return false
    // Pin child references before yielding. Register the parent only after
    // traversal completes, so cancellation never certifies a partial graph.
    Object.freeze(value)
    if (Array.isArray(value)) {
      for (let start = 0; start < value.length; start += materializationChunkSize) {
        const end = Math.min(start + materializationChunkSize, value.length)
        for (let index = start; index < end; index++) {
          if (!freezeMaterialization(value[index])) return false
        }
        if (end < value.length) yield* yieldToEventLoop
      }
    } else {
      const record = value as Record<string, unknown>
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue
        const child = record[key]
        if (typeof child === 'object' && child !== null && !(yield* freezeChunks(child))) return false
      }
    }
    return registerFrozen(value)
  })

export const freezeMaterializationEffect = (value: unknown): Effect.Effect<void> =>
  typeof value === 'object' && value !== null ? Effect.asVoid(freezeChunks(value)) : Effect.void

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
    if (allFrozen) registerFrozen(Object.freeze(value))
  }
  return value
}
