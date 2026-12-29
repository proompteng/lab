import { Clock, Deferred, Effect, Exit, Fiber } from 'effect'

import { createBoundedLruMap } from '../../lru'
import type { BrokerReadError } from './failures'
import type { Account, AccountConfigurationObservation, AssetObservation, ReadResult } from './model'

export const defaultEntryEligibilityCacheTtlMs = 2_000
export const defaultEntryEligibilityAssetCacheMaxEntries = 64

export interface EntryEligibilitySource {
  readonly assetBySymbol: (symbol: string) => Effect.Effect<ReadResult<AssetObservation>, BrokerReadError>
  readonly account: Effect.Effect<ReadResult<Account>, BrokerReadError>
  readonly accountConfiguration: Effect.Effect<ReadResult<AccountConfigurationObservation>, BrokerReadError>
}

export interface EntryEligibilityCacheOptions {
  readonly ttlMs?: number
  readonly maxAssetEntries?: number
}

export interface EntryEligibilityCache {
  readonly ttlMs: number
  readonly asset: (symbol: string) => Effect.Effect<ReadResult<AssetObservation>, BrokerReadError>
  readonly account: Effect.Effect<ReadResult<Account>, BrokerReadError>
  readonly accountConfiguration: Effect.Effect<ReadResult<AccountConfigurationObservation>, BrokerReadError>
  readonly refreshAccount: Effect.Effect<ReadResult<Account>, BrokerReadError>
  readonly refreshAccountConfiguration: Effect.Effect<ReadResult<AccountConfigurationObservation>, BrokerReadError>
  readonly invalidate: Effect.Effect<void>
}

interface CachedEntry<A> {
  readonly value: A
  readonly cachedAtMs: number
  readonly observedAtMs: number
}

interface InFlightEntry<A> {
  readonly generation: number
  readonly deferred: Deferred.Deferred<A, BrokerReadError>
  waiters: number
  fiber: Fiber.Fiber<void, never> | undefined
}

const isEntryFresh = <A>(entry: CachedEntry<A> | undefined, nowMs: number, ttlMs: number): entry is CachedEntry<A> =>
  entry !== undefined &&
  nowMs >= entry.cachedAtMs &&
  nowMs - entry.cachedAtMs < ttlMs &&
  Number.isFinite(entry.observedAtMs) &&
  nowMs >= entry.observedAtMs &&
  nowMs - entry.observedAtMs < ttlMs

const cloneReadResult = <A>(result: A): A => structuredClone(result)

/**
 * Per-adapter short-TTL bounded-LRU + reference-counted singleflight cache for EntryEligibility bursts.
 * Never used for ExecutionAuthorization or direct BrokerRead.assetBySymbol calls.
 */
export const makeEntryEligibilityCache = (
  source: EntryEligibilitySource,
  options: EntryEligibilityCacheOptions = {},
): EntryEligibilityCache => {
  const ttlMs = options.ttlMs ?? defaultEntryEligibilityCacheTtlMs
  const maxAssetEntries = options.maxAssetEntries ?? defaultEntryEligibilityAssetCacheMaxEntries
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError(`EntryEligibilityCache requires a positive finite ttlMs, received ${String(ttlMs)}`)
  }

  let generation = 0
  const assets = createBoundedLruMap<string, CachedEntry<ReadResult<AssetObservation>>>(maxAssetEntries)
  const assetInFlight = new Map<string, InFlightEntry<ReadResult<AssetObservation>>>()

  let cachedAccount: CachedEntry<ReadResult<Account>> | undefined
  let accountInFlight: InFlightEntry<ReadResult<Account>> | undefined

  let cachedConfiguration: CachedEntry<ReadResult<AccountConfigurationObservation>> | undefined
  let configurationInFlight: InFlightEntry<ReadResult<AccountConfigurationObservation>> | undefined

  const invalidate: Effect.Effect<void> = Effect.sync(() => {
    generation += 1
    assets.clear()
    cachedAccount = undefined
    cachedConfiguration = undefined
    assetInFlight.clear()
    accountInFlight = undefined
    configurationInFlight = undefined
  })

  const makeSlotReader = <A extends ReadResult<{ readonly observedAt: string }>>(params: {
    readonly upstream: Effect.Effect<A, BrokerReadError>
    readonly getCached: () => CachedEntry<A> | undefined
    readonly setCached: (entry: CachedEntry<A>) => void
    readonly getInFlight: () => InFlightEntry<A> | undefined
    readonly setInFlight: (entry: InFlightEntry<A> | undefined) => void
  }) => {
    const read = (forceRefresh: boolean): Effect.Effect<A, BrokerReadError> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis
          if (!forceRefresh) {
            const cached = params.getCached()
            if (isEntryFresh(cached, nowMs, ttlMs)) {
              return cloneReadResult(cached.value)
            }
          }

          let entry = forceRefresh ? undefined : params.getInFlight()
          if (entry !== undefined && entry.generation === generation) {
            entry.waiters += 1
          } else {
            const deferred = yield* Deferred.make<A, BrokerReadError>()
            const created: InFlightEntry<A> = {
              generation,
              deferred,
              waiters: 1,
              fiber: undefined,
            }
            if (!forceRefresh) {
              params.setInFlight(created)
            }
            const producer = Effect.exit(restore(params.upstream)).pipe(
              Effect.flatMap((exit) =>
                Effect.gen(function* () {
                  const completedAtMs = yield* Clock.currentTimeMillis
                  if (!forceRefresh && params.getInFlight() === created) {
                    params.setInFlight(undefined)
                  }
                  if (Exit.isSuccess(exit) && created.generation === generation) {
                    const observedAtMs = Date.parse(exit.value.value.observedAt)
                    if (Number.isFinite(observedAtMs)) {
                      params.setCached({
                        value: cloneReadResult(exit.value),
                        cachedAtMs: completedAtMs,
                        observedAtMs,
                      })
                    }
                  }
                  yield* Deferred.done(created.deferred, exit)
                }),
              ),
              Effect.asVoid,
            )
            created.fiber = yield* Effect.forkDetach(producer, { startImmediately: true })
            entry = created
          }

          const activeEntry = entry
          const result = yield* restore(Deferred.await(activeEntry.deferred)).pipe(
            Effect.onInterrupt(() =>
              Effect.suspend(() => {
                activeEntry.waiters -= 1
                if (activeEntry.waiters > 0) return Effect.void
                if (!forceRefresh && params.getInFlight() === activeEntry) {
                  params.setInFlight(undefined)
                }
                return activeEntry.fiber === undefined
                  ? Effect.void
                  : Effect.asVoid(Fiber.interrupt(activeEntry.fiber))
              }),
            ),
          )
          return cloneReadResult(result)
        }),
      )
    return read
  }

  const readAsset = (symbol: string): Effect.Effect<ReadResult<AssetObservation>, BrokerReadError> =>
    Effect.suspend(() =>
      makeSlotReader<ReadResult<AssetObservation>>({
        upstream: source.assetBySymbol(symbol),
        getCached: () => assets.get(symbol),
        setCached: (entry) => assets.set(symbol, entry),
        getInFlight: () => assetInFlight.get(symbol),
        setInFlight: (entry) => {
          if (entry === undefined) {
            assetInFlight.delete(symbol)
          } else {
            assetInFlight.set(symbol, entry)
          }
        },
      })(false),
    )

  const accountReader = makeSlotReader<ReadResult<Account>>({
    upstream: source.account,
    getCached: () => cachedAccount,
    setCached: (entry) => {
      cachedAccount = entry
    },
    getInFlight: () => accountInFlight,
    setInFlight: (entry) => {
      accountInFlight = entry
    },
  })

  const configurationReader = makeSlotReader<ReadResult<AccountConfigurationObservation>>({
    upstream: source.accountConfiguration,
    getCached: () => cachedConfiguration,
    setCached: (entry) => {
      cachedConfiguration = entry
    },
    getInFlight: () => configurationInFlight,
    setInFlight: (entry) => {
      configurationInFlight = entry
    },
  })

  return {
    ttlMs,
    asset: readAsset,
    account: accountReader(false),
    accountConfiguration: configurationReader(false),
    refreshAccount: accountReader(true),
    refreshAccountConfiguration: configurationReader(true),
    invalidate,
  }
}
