import { Clock, Effect, Result } from 'effect'

import { createBoundedLruMap } from '../../lru'
import {
  AssetStatus,
  decodeAssetSymbol,
  type AssetObservation,
  type AssetReadPurpose,
  type BrokerReadShape,
  type ReadResult,
} from './model'

type AssetRead = ReadResult<AssetObservation>
type RetainedAsset = {
  readonly checkedAt: number
  readonly expiresAt: number
  readonly result: AssetRead
}

export const defaultSessionAssetMaxAgeMs = 60_000
export const defaultAssetCacheMaxEntries = 64

const isCacheableAsset = (asset: AssetObservation): boolean => asset.status === AssetStatus.Active && asset.tradable

/**
 * Session-bounded LRU cache for active, tradable asset metadata.
 * `readFresh` always queries the broker (preserving opening-short locate freshness) and refreshes the cache;
 * `read` serves cached entries only within TTL and without clock rollback, preserving real `observedAt` and evidence.
 */
export const makeSessionAssetRead = (
  fresh: BrokerReadShape['assetBySymbol'],
  maxAgeMs = defaultSessionAssetMaxAgeMs,
  maxEntries = defaultAssetCacheMaxEntries,
) =>
  Effect.sync(() => {
    const retainable = Number.isFinite(maxAgeMs) && maxAgeMs > 0 && Number.isSafeInteger(maxEntries) && maxEntries > 0
    const retained = retainable ? createBoundedLruMap<string, RetainedAsset>(maxEntries) : undefined
    let generation = 0

    const invalidate: Effect.Effect<void> = Effect.sync(() => {
      generation += 1
      retained?.clear()
    })

    const decodeKey = (symbol: string): string | undefined => {
      const decoded = decodeAssetSymbol(symbol)
      return Result.isSuccess(decoded) ? decoded.success : undefined
    }

    const readFresh: BrokerReadShape['assetBySymbol'] = (symbol: string, purpose: AssetReadPurpose) => {
      const key = decodeKey(symbol)
      if (key === undefined) return fresh(symbol, purpose)
      return Effect.gen(function* () {
        const startedAt = yield* Clock.currentTimeMillis
        const readGeneration = generation
        const result = yield* fresh(symbol, purpose).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              retained?.delete(key)
            }),
          ),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              retained?.delete(key)
            }),
          ),
        )
        const completedAt = yield* Clock.currentTimeMillis
        const observedAtMs = Date.parse(result.value.observedAt)
        const expiresAt = Math.min(startedAt + maxAgeMs, observedAtMs + maxAgeMs)
        if (
          retained !== undefined &&
          generation === readGeneration &&
          isCacheableAsset(result.value) &&
          Number.isFinite(observedAtMs) &&
          completedAt >= startedAt &&
          observedAtMs <= completedAt &&
          completedAt < expiresAt
        ) {
          retained.set(key, {
            checkedAt: completedAt,
            expiresAt,
            result: structuredClone(result),
          })
        } else {
          retained?.delete(key)
        }
        return result
      })
    }

    const read: BrokerReadShape['assetBySymbol'] = (symbol: string, purpose: AssetReadPurpose) => {
      const key = decodeKey(symbol)
      if (key === undefined) return fresh(symbol, purpose)
      return Effect.gen(function* () {
        const startedAt = yield* Clock.currentTimeMillis
        const entry = retained?.peek(key)
        if (
          retained !== undefined &&
          entry !== undefined &&
          startedAt >= entry.checkedAt &&
          startedAt < entry.expiresAt
        ) {
          retained.set(key, { ...entry, checkedAt: startedAt })
          return structuredClone(entry.result)
        }
        retained?.delete(key)
        return yield* readFresh(symbol, purpose)
      })
    }

    return { read, readFresh, invalidate } as const
  })
