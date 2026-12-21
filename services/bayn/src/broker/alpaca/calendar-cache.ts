import { Clock, Effect, Semaphore } from 'effect'

import { invalidRequest } from './failures'
import {
  BrokerRead,
  decodeMarketCalendarQuery,
  type BrokerReadShape,
  type MarketCalendarObservation,
  type MarketCalendarQuery,
  type ReadResult,
} from './model'

type CalendarRead = ReadResult<MarketCalendarObservation>
type RetainedCalendar = {
  readonly query: MarketCalendarQuery
  readonly checkedAt: number
  readonly expiresAt: number
  readonly result: CalendarRead
}

const millisecondsPerDay = 86_400_000

const nextCalendarBoundary = (calendar: MarketCalendarObservation, startedAt: number): number => {
  let boundary = (Math.floor(startedAt / millisecondsPerDay) + 1) * millisecondsPerDay
  const retainEarlier = (at: string) => {
    const instant = Date.parse(at)
    if (instant > startedAt) boundary = Math.min(boundary, instant)
  }
  for (const session of calendar.sessions) {
    retainEarlier(session.openAt)
    retainEarlier(session.closeAt)
  }
  for (const session of calendar.providerSessions) {
    retainEarlier(session.regularOpenAt)
    retainEarlier(session.regularCloseAt)
    retainEarlier(session.sessionOpenAt)
    retainEarlier(session.sessionCloseAt)
  }
  return boundary
}

export const defaultSessionMarketCalendarMaxAgeMs = 15 * 60_000
export const defaultMarketCalendarCacheMaxEntries = 8

const calendarCacheKey = (query: MarketCalendarQuery): string => `${query.start}:${query.end}`

const makeRetainedMarketCalendarRead = (
  fresh: BrokerReadShape['marketCalendar'],
  maxAgeMs: number,
  maxEntries: number,
) =>
  Effect.gen(function* () {
    const reads = yield* Semaphore.make(1)
    const retained = new Map<string, RetainedCalendar>()
    let generation = 0
    const retainable =
      (maxAgeMs === Number.POSITIVE_INFINITY || (Number.isFinite(maxAgeMs) && maxAgeMs > 0)) &&
      Number.isSafeInteger(maxEntries) &&
      maxEntries > 0
    const invalidate: Effect.Effect<void> = Effect.sync(() => {
      generation += 1
      retained.clear()
    })
    const read: BrokerReadShape['marketCalendar'] = (query: MarketCalendarQuery) =>
      Effect.fromResult(decodeMarketCalendarQuery(query)).pipe(
        Effect.mapError((cause) => invalidRequest('market-calendar', 'invalid Alpaca market calendar query', cause)),
        Effect.map((decoded) => ({ start: decoded.start, end: decoded.end })),
        Effect.flatMap((decoded) =>
          reads.withPermits(1)(
            Effect.gen(function* () {
              const startedAt = yield* Clock.currentTimeMillis
              const key = calendarCacheKey(decoded)
              const entry = retained.get(key)
              if (retainable && entry !== undefined && startedAt >= entry.checkedAt && startedAt < entry.expiresAt) {
                retained.delete(key)
                retained.set(key, { ...entry, checkedAt: startedAt })
                return structuredClone(entry.result)
              }

              // A failed or interrupted refresh cannot restore the previous observation for this key
              // and must not evict unrelated valid entries.
              retained.delete(key)
              const readGeneration = generation
              const result = yield* fresh(decoded)
              const completedAt = yield* Clock.currentTimeMillis
              const boundary = nextCalendarBoundary(result.value, startedAt)
              const expiresAt = Number.isFinite(maxAgeMs) ? Math.min(boundary, startedAt + maxAgeMs) : boundary
              if (retainable && generation === readGeneration && completedAt >= startedAt && completedAt < expiresAt) {
                retained.delete(key)
                retained.set(key, {
                  query: decoded,
                  checkedAt: completedAt,
                  expiresAt,
                  result: structuredClone(result),
                })
                while (retained.size > maxEntries) {
                  const oldestKey = retained.keys().next().value
                  if (oldestKey === undefined) break
                  retained.delete(oldestKey)
                }
              }
              return result
            }),
          ),
        ),
      )
    return { read, invalidate } as const
  })

/** Session-bounded LRU reader fenced by session/UTC boundaries, TTL, clock rollback, and explicit invalidation. */
export const makeSessionMarketCalendarRead = (
  fresh: BrokerReadShape['marketCalendar'],
  maxAgeMs = defaultSessionMarketCalendarMaxAgeMs,
  maxEntries = defaultMarketCalendarCacheMaxEntries,
) => makeRetainedMarketCalendarRead(fresh, maxAgeMs, maxEntries)

/** One recovery pass owns this reader; it must never be retained by the broker session or across passes. */
export const makePassMarketCalendarRead = (
  fresh: BrokerReadShape['marketCalendar'],
  maxEntries = defaultMarketCalendarCacheMaxEntries,
) => makeRetainedMarketCalendarRead(fresh, Number.POSITIVE_INFINITY, maxEntries).pipe(Effect.map((cache) => cache.read))

/** Share the discovery read with decision preparation within the original bounded recovery pass only. */
export const withPassMarketCalendarRead = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const broker = yield* BrokerRead
    const marketCalendar = yield* makePassMarketCalendarRead(broker.marketCalendar)
    return yield* effect.pipe(Effect.provideService(BrokerRead, { ...broker, marketCalendar }))
  })
