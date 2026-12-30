import { Result } from 'effect'

import { intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { compareRecords } from '../market-data/intraday/verification'
import {
  hasEvaluatedTrailing5sTradeBucketForSnapshot,
  trailing5sTradeBucketsForSnapshot,
  type StrategyMarketSnapshot,
} from '../market-data/streaming/snapshot'
import { isUtcSourceTimestamp } from '../schemas'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { JevContractError } from './contract'
import {
  TRAILING_5S_TRADE_BUCKET_DURATION_MS,
  TRAILING_5S_TRADE_BUCKET_MAX_AGE_MS,
  evaluateTrailing5sTradeBucketTiming,
  isValidTrailing5sTradeBucketValues,
  type TimedTrailing5sTradeBucket,
  type Trailing5sTradeBucket,
} from './trade-anchored-entry'

const NANOS_PER_MS = 1_000_000n

export interface Trailing5sTradeBucketQueryOptions {
  readonly evaluatedAt?: string
  readonly maximumAgeMs?: number
  readonly currentSnapshot?: StrategyMarketSnapshot
}

const formatBucketTimestamp = (nanos: bigint): string => new Date(Number(nanos / NANOS_PER_MS)).toISOString()

const isUtcTimestampString = (value: unknown): value is string =>
  typeof value === 'string' && isUtcSourceTimestamp(value)

const resolveSingleSnapshotTrailing5sTradeBucket = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
  evaluatedAt: string,
  maximumAgeMs: number,
): Result.Result<Trailing5sTradeBucket | undefined, JevContractError> => {
  const snapshotObservedAt = snapshot.manifest?.observedAt
  if (
    !isUtcTimestampString(snapshotObservedAt) ||
    !isUtcTimestampString(evaluatedAt) ||
    !Number.isSafeInteger(maximumAgeMs) ||
    maximumAgeMs < 0
  ) {
    return Result.succeed(undefined)
  }

  const evaluatedAtNanos = intradayInstantNanos(evaluatedAt)
  const snapshotObservedAtNanos = intradayInstantNanos(snapshotObservedAt)
  const cutoffNanos = evaluatedAtNanos < snapshotObservedAtNanos ? evaluatedAtNanos : snapshotObservedAtNanos
  const durationNanos = millisecondsAsNanos(TRAILING_5S_TRADE_BUCKET_DURATION_MS)
  const maximumAgeNanos = millisecondsAsNanos(maximumAgeMs)

  const preCompacted = trailing5sTradeBucketsForSnapshot(snapshot)?.[symbol]
  if (preCompacted !== undefined) {
    if (!isValidTrailing5sTradeBucketValues(preCompacted)) return Result.succeed(undefined)
    const timing = evaluateTrailing5sTradeBucketTiming(preCompacted, evaluatedAt, maximumAgeMs)
    if (timing.status === 'FRESH') {
      return Result.succeed(timing.bucketEndNanos <= snapshotObservedAtNanos ? preCompacted : undefined)
    }
    if (timing.status === 'UNTIMED') {
      // Preserve legacy signed historical receipts at their exact cut time only.
      return Result.succeed(
        evaluatedAtNanos === snapshotObservedAtNanos && maximumAgeMs >= TRAILING_5S_TRADE_BUCKET_MAX_AGE_MS
          ? preCompacted
          : undefined,
      )
    }
    // Never fall back to a partial compacted snapshot.trades row on stale/future/invalid precompacted evidence.
    return Result.succeed(undefined)
  }

  if (hasEvaluatedTrailing5sTradeBucketForSnapshot(snapshot, symbol)) {
    return Result.succeed(undefined)
  }

  const bucketsByStart = new Map<bigint, (typeof snapshot.trades)[number][]>()
  const poisonedBuckets = new Set<bigint>()

  for (const trade of snapshot.trades) {
    if (trade.symbol !== symbol) continue
    if (!isUtcTimestampString(trade.eventAt) || !isUtcTimestampString(trade.ingestedAt)) continue
    if (!Number.isFinite(trade.size) || trade.size <= 0) continue
    const eventNanos = intradayInstantNanos(trade.eventAt)
    if (eventNanos < 0n) continue
    const bucketStartNanos = (eventNanos / durationNanos) * durationNanos
    const bucketEndNanos = bucketStartNanos + durationNanos
    if (bucketEndNanos > cutoffNanos || evaluatedAtNanos - bucketEndNanos > maximumAgeNanos) continue
    if (intradayInstantNanos(trade.ingestedAt) > cutoffNanos) {
      poisonedBuckets.add(bucketStartNanos)
      continue
    }
    let rows = bucketsByStart.get(bucketStartNanos)
    if (rows === undefined) {
      rows = []
      bucketsByStart.set(bucketStartNanos, rows)
    }
    rows.push(trade)
  }

  let bestStartNanos: bigint | undefined
  for (const startNanos of bucketsByStart.keys()) {
    if (poisonedBuckets.has(startNanos)) continue
    if (bestStartNanos === undefined || startNanos > bestStartNanos) {
      bestStartNanos = startNanos
    }
  }
  if (bestStartNanos === undefined) return Result.succeed(undefined)
  const selected = bucketsByStart.get(bestStartNanos)!

  return Result.gen(function* () {
    let high = 0n
    let low = 0n
    let close = 0n
    let latest: (typeof snapshot.trades)[number] | undefined
    let tradeCount = 0
    for (const trade of selected) {
      const price = yield* priceNumberToMicros(trade.price, `5s trade for ${symbol}`, 'NEAREST')
      if (price <= 0n) return undefined
      if (high === 0n || price > high) high = price
      if (low === 0n || price < low) low = price
      tradeCount++
      if (latest === undefined || compareRecords(latest, trade) <= 0) {
        latest = trade
        close = price
      }
    }
    if (tradeCount === 0) return undefined
    const bucket: TimedTrailing5sTradeBucket = {
      bucketStartAt: formatBucketTimestamp(bestStartNanos),
      bucketEndAt: formatBucketTimestamp(bestStartNanos + durationNanos),
      highPriceMicros: high.toString(),
      lowPriceMicros: low.toString(),
      closePriceMicros: close.toString(),
      tradeCount,
    }
    return bucket
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: `5s trade bucket conversion failed for ${symbol}`, cause }),
    ),
  )
}

export const trailing5sTradeBucketForSymbol = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
  options?: Trailing5sTradeBucketQueryOptions,
): Result.Result<Trailing5sTradeBucket | undefined, JevContractError> => {
  const evaluatedAt = options?.evaluatedAt ?? snapshot.manifest?.observedAt
  const maximumAgeMs = options?.maximumAgeMs ?? TRAILING_5S_TRADE_BUCKET_MAX_AGE_MS
  if (!isUtcTimestampString(evaluatedAt) || !Number.isSafeInteger(maximumAgeMs) || maximumAgeMs < 0) {
    return Result.succeed(undefined)
  }
  const currentSnapshot = options?.currentSnapshot
  if (currentSnapshot !== undefined) {
    const currentResult = resolveSingleSnapshotTrailing5sTradeBucket(currentSnapshot, symbol, evaluatedAt, maximumAgeMs)
    if (Result.isFailure(currentResult) || currentResult.success !== undefined) return currentResult
    const currentObservedAt = currentSnapshot.manifest?.observedAt
    const snapshotObservedAt = snapshot.manifest?.observedAt
    if (
      hasEvaluatedTrailing5sTradeBucketForSnapshot(currentSnapshot, symbol) &&
      isUtcTimestampString(currentObservedAt) &&
      isUtcTimestampString(snapshotObservedAt) &&
      intradayInstantNanos(currentObservedAt) >= intradayInstantNanos(snapshotObservedAt)
    ) {
      return Result.succeed(undefined)
    }
  }
  return resolveSingleSnapshotTrailing5sTradeBucket(snapshot, symbol, evaluatedAt, maximumAgeMs)
}
