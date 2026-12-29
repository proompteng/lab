import { BigDecimal, Result } from 'effect'

import type { IntradayRecordIdentity } from '../market-data/intraday/model'
import { numberToMicros, scaledNumber } from '../strategy/execution-model/fixed-point'
import type { VisualBar } from './chart-evidence'

export type IexSource = Pick<IntradayRecordIdentity, 'universeId' | 'universeSymbolHash' | 'feed' | 'delayClass'>

export const matchesObservedIexSource = (record: IexSource & { readonly provider: string }, source: IexSource) =>
  record.provider === 'alpaca' &&
  record.feed === 'iex' &&
  record.feed === source.feed &&
  record.delayClass === 'real_time_exchange_only' &&
  record.delayClass === source.delayClass &&
  record.universeId === source.universeId &&
  record.universeSymbolHash === source.universeSymbolHash

export const signalPriceMicros = (value: number, field: string) =>
  Result.gen(function* () {
    yield* numberToMicros(value, field)
    const rounded = BigDecimal.round(BigDecimal.fromNumberUnsafe(value), { scale: 6, mode: 'half-ceil' })
    return yield* scaledNumber(Number(BigDecimal.scale(rounded, 6).value), field, 1)
  })

export const signalIndicatorName = (name: string) =>
  name
    .replace(/PriceMicros$/, 'PriceUsd')
    .replace('rsi14Micros', 'rsi14')
    .replace('realizedVolatility60ReturnsPpm', 'realizedVolatility60ReturnsRatio')

/** Returns use the open at the exact horizon. Never bridge a missing minute for volatility. */
export const signalWindowStatistics = (bars: readonly VisualBar[]) => {
  const last = bars.at(-1)!
  const returnsBps: Record<string, number | null> = { '1': null, '5': null, '15': null, '30': null }
  let earlyCount = 0
  let earlyVolume = 0
  let recentCount = 0
  let recentVolume = 0
  const minuteReturns: number[] = []
  let minuteReturnSum = 0
  let previous: VisualBar | undefined
  for (const bar of bars) {
    const offset = bar.minuteBeforeWindowEnd
    if (offset === 1 || offset === 5 || offset === 15 || offset === 30) {
      returnsBps[String(offset)] = (last.close / bar.open - 1) * 10_000
    }
    if (offset <= 15) {
      recentCount += 1
      recentVolume += bar.volume
    } else if (offset <= 30) {
      earlyCount += 1
      earlyVolume += bar.volume
    }
    if (previous !== undefined && previous.minuteBeforeWindowEnd - offset === 1) {
      const ret = Math.log(bar.close / previous.close)
      minuteReturns.push(ret)
      minuteReturnSum += ret
    }
    previous = bar
  }
  let volatilityBps: number | null = null
  if (minuteReturns.length > 0) {
    const mean = minuteReturnSum / minuteReturns.length
    let sqSum = 0
    for (const value of minuteReturns) sqSum += (value - mean) ** 2
    volatilityBps = Math.sqrt(sqSum / minuteReturns.length) * 10_000
  }
  return {
    returnsBps,
    minuteLogReturnVolatilityBps: volatilityBps,
    recent15mVolumeToPrior15m:
      earlyCount !== 15 || recentCount !== 15 || earlyVolume === 0 ? null : recentVolume / earlyVolume,
  }
}
