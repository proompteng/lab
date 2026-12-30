import { Result, Schema } from 'effect'

import type { FeeActivity } from '../broker/alpaca/model'
import type { CryptoTakerFeeBps } from '../broker/crypto-fees'
import { instrumentMarket, MarketKind } from '../instruments'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { IsoDateSchema, isUtcSourceTimestamp } from '../schemas'
import { calculateSessionFees, type FeeInput } from '../strategy/execution-model/fees'
import { newYorkDateFromEpochMillis } from '../time'
import type { SessionReentryError, SessionReentryFeeModel } from './session-reentry-policy'

export interface SessionEquityFee extends Pick<FeeActivity, 'accountId' | 'activityId' | 'date' | 'netAmountMicros'> {
  readonly availableAt: string
}

export interface SessionFeeLeg extends FeeInput {
  readonly tradingDate: string
  readonly brokerOrderId: string
  readonly explicitFeeMicros: bigint
}

const isIsoDate = Schema.is(IsoDateSchema)

const invalid = (message: string): Result.Result<never, SessionReentryError> =>
  Result.fail({ _tag: 'SessionReentryError', message })

const max = (left: bigint, right: bigint) => (left > right ? left : right)

// TAF is capped per sell order. Collect partial executions before applying the dated schedule.
const feeInputs = (legs: readonly SessionFeeLeg[]): readonly FeeInput[] => {
  const byOrder = new Map<string, FeeInput>()
  const inputs: FeeInput[] = []
  for (const leg of legs) {
    if (instrumentMarket(leg.symbol) !== MarketKind.Equity) {
      inputs.push(leg)
      continue
    }
    const key = `${leg.brokerOrderId}\0${leg.side}`
    const previous = byOrder.get(key)
    byOrder.set(
      key,
      previous === undefined
        ? leg
        : {
            symbol: leg.symbol,
            side: leg.side,
            quantityAtoms: previous.quantityAtoms + leg.quantityAtoms,
            notionalMicros: previous.notionalMicros + leg.notionalMicros,
          },
    )
  }
  return [...inputs, ...byOrder.values()]
}

export const sessionFeeBounds = (
  legs: readonly SessionFeeLeg[],
  postings: readonly SessionEquityFee[],
  accountId: string | undefined,
  asOf: string | undefined,
  model: SessionReentryFeeModel,
  takerFeeBps: CryptoTakerFeeBps,
) =>
  Result.gen(function* () {
    const price = (daily: readonly SessionFeeLeg[], date: string) =>
      calculateSessionFees(feeInputs(daily), model, 1_000_000n, takerFeeBps, date).pipe(
        Result.mapError(
          (cause): SessionReentryError => ({
            _tag: 'SessionReentryError',
            message: `Failed to calculate session trading fees for ${date}: ${cause._tag}`,
          }),
        ),
      )
    const sideModeled = (daily: readonly SessionFeeLeg[], side: FeeInput['side'], date: string) => {
      const sideLegs = daily.filter((leg) => leg.side === side)
      return sideLegs.length === 0 ? Result.succeed(0n) : price(sideLegs, date).pipe(Result.map((f) => f.totalMicros))
    }
    const days = Map.groupBy(
      postings.length === 0 ? [] : legs.filter((leg) => instrumentMarket(leg.symbol) === MarketKind.Equity),
      (leg) => leg.tradingDate,
    )
    const seen = new Set<string>()
    const debits = new Map<string, bigint>()
    for (const fee of postings) {
      if (fee.accountId !== accountId) continue
      if (!isIsoDate(fee.date)) return yield* invalid('Invalid session fee date')
      if (!days.has(fee.date)) continue
      if (!isUtcSourceTimestamp(fee.availableAt)) return yield* invalid('Invalid fee availability timestamp')
      if (newYorkDateFromEpochMillis(Date.parse(fee.availableAt)) < fee.date)
        return yield* invalid('Session fee availability predates its trading date')
      if (asOf !== undefined && compareIntradayInstants(fee.availableAt, asOf) > 0) continue
      if (
        fee.activityId.trim().length === 0 ||
        seen.has(fee.activityId) ||
        !/^(?:0|-?[1-9][0-9]*)$/.test(fee.netAmountMicros)
      )
        return yield* invalid('Invalid or duplicate session fee evidence')
      seen.add(fee.activityId)
      const delta = BigInt(fee.netAmountMicros)
      if (delta < 0n) debits.set(fee.date, (debits.get(fee.date) ?? 0n) - delta)
    }
    return (trip: readonly SessionFeeLeg[]) =>
      Result.gen(function* () {
        let total = 0n
        let unresolved = 0n
        for (const [date, daily] of Map.groupBy(trip, (leg) => leg.tradingDate)) {
          const modeled = yield* price(daily, date)
          let buy = 0n
          let sell = 0n
          for (const leg of daily) {
            if (leg.side === 'buy') buy += leg.explicitFeeMicros
            else sell += leg.explicitFeeMicros
          }
          const sellModeled = buy > 0n ? yield* sideModeled(daily, 'sell', date) : 0n
          const buyModeled = sell > 0n ? yield* sideModeled(daily, 'buy', date) : 0n
          const floor = max(max(modeled.totalMicros, buy + sell), max(buy + sellModeled, buyModeled + sell))
          const debit = instrumentMarket(daily[0]!.symbol) === MarketKind.Equity ? debits.get(date) : undefined
          if (debit === undefined) {
            total += floor
            continue
          }
          const statementLegs = days.get(date)!
          if (statementLegs.length === daily.length) {
            const paid = max(floor, debit)
            total += paid
            const excess = max(0n, debit - modeled.totalMicros)
            unresolved += max(0n, floor + excess - paid)
            continue
          }
          total += floor
          // An equity statement has no symbol. Only its excess over the day's schedule
          // can erode this trade's modeled profit. Do not charge every trade the full debit.
          const statement = yield* price(statementLegs, date)
          const excess = max(0n, debit - statement.totalMicros)
          unresolved += excess
        }
        if (total <= 0n) return yield* invalid('Missing trading fee evidence for closed round trip')
        return { total, unresolved }
      })
  })
