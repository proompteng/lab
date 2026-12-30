import { Schema } from 'effect'

import { IsoDateSchema, PositiveFiniteSchema, SymbolSchema } from '../schemas'

export const openingContextMinutes = 30
export const maximumUnverifiedGap = 0.2

// Minutes before the previous regular close, then OHLCV. IEX can omit minutes without trades.
export const ClosingMinuteSchema = Schema.Tuple([
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(openingContextMinutes)),
  PositiveFiniteSchema,
  PositiveFiniteSchema,
  PositiveFiniteSchema,
  PositiveFiniteSchema,
  Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
]).check(
  Schema.makeFilter(([, open, high, low, close]) => low <= Math.min(open, close) && high >= Math.max(open, close)),
)

export const ClosingBarsSchema = Schema.Array(ClosingMinuteSchema).check(
  Schema.isBetweenLength(1, openingContextMinutes),
  Schema.makeFilter(
    (bars) => bars.at(-1)?.[0] === 1 && bars.every(([minute], i) => i === 0 || bars[i - 1]![0] > minute),
  ),
)

export const XenonP2ExpectancyCovSchema = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(-12),
  Schema.isLessThanOrEqualTo(12),
)

export const XenonP2ExpectancyVarSchema = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(9),
)

export const XenonP2ExpectancyDaySchema = Schema.Struct({
  checkpointCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  observationCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  benchCov: XenonP2ExpectancyCovSchema,
  benchVar: XenonP2ExpectancyVarSchema,
  breadthCov: XenonP2ExpectancyCovSchema,
  breadthVar: XenonP2ExpectancyVarSchema,
  relativeCov: XenonP2ExpectancyCovSchema,
  relativeVar: XenonP2ExpectancyVarSchema,
})
export type XenonP2ExpectancyDay = typeof XenonP2ExpectancyDaySchema.Type

const session = Schema.Struct({
  sessionDate: IsoDateSchema,
  symbols: Schema.Record(
    SymbolSchema,
    Schema.Struct({
      close: Schema.Finite.check(Schema.isGreaterThan(0)),
      rangeBps: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      volume: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      closingBars: Schema.optionalKey(ClosingBarsSchema),
    }),
  ),
  p2Expectancy: Schema.optionalKey(XenonP2ExpectancyDaySchema),
})

export const XenonHistorySchema = Schema.Array(session).check(
  Schema.isBetweenLength(10, 20),
  Schema.makeFilter((rows) => rows.every((row, i) => i === 0 || (rows[i - 1]?.sessionDate ?? '') < row.sessionDate), {
    expected: 'completed Xenon sessions in strictly increasing date order',
  }),
)
export type XenonHistory = typeof XenonHistorySchema.Type
