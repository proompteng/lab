import { Result } from 'effect'

import { trailing5sTradeBucketsForSnapshot, type StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { JevContractError } from './contract'
import type { Trailing5sTradeBucket } from './trade-anchored-entry'

export const trailing5sTradeBucketForSymbol = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
): Result.Result<Trailing5sTradeBucket | undefined, JevContractError> => {
  const preCompacted = trailing5sTradeBucketsForSnapshot(snapshot)?.[symbol]
  if (preCompacted !== undefined) return Result.succeed(preCompacted)
  const observedMs = Date.parse(snapshot.manifest.observedAt)
  if (!Number.isFinite(observedMs)) return Result.succeed(undefined)
  const bucketEndMs = Math.floor(observedMs / 5_000) * 5_000
  const bucketStartMs = bucketEndMs - 5_000
  const tradesInBucket = snapshot.trades
    .filter((trade) => {
      if (trade.symbol !== symbol) return false
      const ms = Date.parse(trade.eventAt)
      return Number.isFinite(ms) && ms >= bucketStartMs && ms < bucketEndMs
    })
    .sort((left, right) => Date.parse(left.eventAt) - Date.parse(right.eventAt))
  if (tradesInBucket.length === 0) return Result.succeed(undefined)
  return Result.gen(function* () {
    let high = 0n
    let low = 0n
    let close = 0n
    for (const trade of tradesInBucket) {
      const price = yield* priceNumberToMicros(trade.price, `5s trade for ${symbol}`, 'NEAREST')
      if (price <= 0n) return undefined
      if (high === 0n || price > high) high = price
      if (low === 0n || price < low) low = price
      close = price
    }
    return {
      highPriceMicros: high.toString(),
      lowPriceMicros: low.toString(),
      closePriceMicros: close.toString(),
      tradeCount: tradesInBucket.length,
    }
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: `5s trade bucket conversion failed for ${symbol}`, cause }),
    ),
  )
}
