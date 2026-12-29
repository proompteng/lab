/**
 * Bounded O(1) least-recently-used map backed by JavaScript Map insertion order.
 */
export interface BoundedLruMap<K, V> {
  readonly get: (key: K) => V | undefined
  readonly peek: (key: K) => V | undefined
  readonly has: (key: K) => boolean
  readonly set: (key: K, value: V) => void
  readonly delete: (key: K) => boolean
  readonly clear: () => void
  readonly size: () => number
  readonly keys: () => IterableIterator<K>
}

export const createBoundedLruMap = <K, V>(maxEntries: number): BoundedLruMap<K, V> => {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError(`BoundedLruMap requires a positive safe integer maxEntries, received ${String(maxEntries)}`)
  }
  const store = new Map<K, V>()
  return {
    get: (key) => {
      const value = store.get(key)
      if (value === undefined && !store.has(key)) return undefined
      store.delete(key)
      store.set(key, value as V)
      return value
    },
    peek: (key) => store.get(key),
    has: (key) => store.has(key),
    set: (key, value) => {
      if (store.has(key)) {
        store.delete(key)
      } else if (store.size >= maxEntries) {
        const oldest = store.keys().next()
        if (oldest.done !== true) store.delete(oldest.value)
      }
      store.set(key, value)
    },
    delete: (key) => store.delete(key),
    clear: () => store.clear(),
    size: () => store.size,
    keys: () => store.keys(),
  }
}
