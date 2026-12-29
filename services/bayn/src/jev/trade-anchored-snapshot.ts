import { Result } from 'effect'

import { compareIntradayInstants } from '../market-data/intraday/time'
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
  return Result.gen(function* () {
    let high = 0n
    let low = 0n
    let close = 0n
    let closeAt: string | undefined
    let tradeCount = 0
    for (const trade of snapshot.trades) {
      if (trade.symbol !== symbol) continue
      const ms = Date.parse(trade.eventAt)
      if (!Number.isFinite(ms) || ms < bucketStartMs || ms >= bucketEndMs) continue
      const price = yield* priceNumberToMicros(trade.price, `5s trade for ${symbol}`, 'NEAREST')
      if (price <= 0n) return undefined
      if (high === 0n || price > high) high = price
      if (low === 0n || price < low) low = price
      tradeCount++
      if (closeAt === undefined || compareIntradayInstants(closeAt, trade.eventAt) <= 0) {
        closeAt = trade.eventAt
        close = price
      }
    }
    if (tradeCount === 0) return undefined
    return {
      highPriceMicros: high.toString(),
      lowPriceMicros: low.toString(),
      closePriceMicros: close.toString(),
      tradeCount,
    }
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: `5s trade bucket conversion failed for ${symbol}`, cause }),
    ),
  )
}
