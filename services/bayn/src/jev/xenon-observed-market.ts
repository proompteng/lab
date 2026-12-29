import { Schema } from 'effect'

import { TechnicalReadiness } from '../market-data/features/feature-core'
import type { TechnicalMarketFeature } from '../market-data/features/technical-contract'

const Relation = Schema.Literals(['ABOVE', 'BELOW', 'AT', 'UNAVAILABLE'])
export const ObservedMarketSchema = Schema.Struct({
  minuteBars: Schema.Literals(['COMPLETE', 'GAPS']),
  closeVsFiveMinuteVwap: Relation,
  closeVsBollingerBands: Schema.Literals(['ABOVE', 'BELOW', 'INSIDE', 'UNAVAILABLE']),
  fastVsSlowEma: Relation,
  macdVsSignal: Relation,
})

type Scalar = TechnicalMarketFeature['material']['values']['ema12PriceMicros']
const read = (scalar?: Scalar) =>
  scalar?.status === TechnicalReadiness.Ready && scalar.value !== null ? BigInt(scalar.value) : null

const compare = (left: bigint | null, right: bigint | null): typeof Relation.Type => {
  if (left === null || right === null) return 'UNAVAILABLE'
  return left > right ? 'ABOVE' : left < right ? 'BELOW' : 'AT'
}

/** Compare only values from the verified feature window attached to this decision. */
export const observedMarketForCandidate = (input: {
  readonly technical: TechnicalMarketFeature | undefined
  readonly symbol: string
  readonly windowEndMs: number
  readonly observedAtMs: number
  readonly lastBarAtMs: number
  readonly lastCloseMicros: bigint
  readonly hasMinuteGaps: boolean
}): typeof ObservedMarketSchema.Type => {
  const { technical, windowEndMs, lastCloseMicros } = input
  const values =
    technical !== undefined &&
    technical.material.symbol === input.symbol &&
    technical.material.windowEndMs === windowEndMs &&
    technical.computedAtMs <= input.observedAtMs &&
    input.lastBarAtMs + 60_000 === windowEndMs
      ? technical.material.values
      : undefined
  const lower = read(values?.bollingerLowerPriceMicros)
  const upper = read(values?.bollingerUpperPriceMicros)
  return {
    minuteBars: input.hasMinuteGaps ? 'GAPS' : 'COMPLETE',
    closeVsFiveMinuteVwap: compare(lastCloseMicros, read(values?.vwap5mPriceMicros)),
    closeVsBollingerBands:
      lower === null || upper === null || lower > upper
        ? 'UNAVAILABLE'
        : lastCloseMicros < lower
          ? 'BELOW'
          : lastCloseMicros > upper
            ? 'ABOVE'
            : 'INSIDE',
    fastVsSlowEma: compare(read(values?.ema12PriceMicros), read(values?.ema26PriceMicros)),
    macdVsSignal: compare(read(values?.macdPriceMicros), read(values?.macdSignalPriceMicros)),
  }
}
