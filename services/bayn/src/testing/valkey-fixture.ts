import { Clock, Effect, Option } from 'effect'

import { ValkeyCache } from '../valkey-cache'

export const valkeyFixture = () => {
  const values = new Map<string, { value: string; expiresAt: number }>()
  const versions = new WeakMap<object, symbol>()
  const current = (key: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        const entry = values.get(key)
        return entry !== undefined && entry.expiresAt > now ? entry : undefined
      }),
    )
  const put: ValkeyCache['Service']['put'] = ({ key, value, ttlMs }) =>
    Effect.gen(function* () {
      values.set(key, { value, expiresAt: (yield* Clock.currentTimeMillis) + ttlMs })
    })
  const cache = ValkeyCache.of({
    get: (key) => current(key).pipe(Effect.map((entry) => Option.fromNullishOr(entry?.value))),
    getVersioned: (key, expected) =>
      Effect.gen(function* () {
        const entry = yield* current(key)
        if (entry === undefined) return { _tag: 'Missing' }
        const version = versions.get(entry) ?? Symbol()
        versions.set(entry, version)
        return version === expected ? { _tag: 'Unchanged' } : { _tag: 'Value', value: entry.value, version }
      }),
    existsAll: (keys, expectedVersions) =>
      Effect.gen(function* () {
        for (let index = 0; index < keys.length; index++) {
          const entry = yield* current(keys[index]!)
          if (entry === undefined) return false
          if (expectedVersions !== undefined) {
            const expected = expectedVersions[index]
            if (expected === undefined || versions.get(entry) !== expected) return false
          }
        }
        return true
      }),
    put,
    putAll: (writes) => Effect.forEach(writes, put, { discard: true }),
    remove: (key) =>
      Effect.sync(() => {
        values.delete(key)
      }),
  })
  return { cache, values }
}
