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

export const RecurringWindowPriceSchema = Schema.Tuple([
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThan(390)),
  PositiveFiniteSchema,
])

export const RecurringWindowPricesSchema = Schema.Array(RecurringWindowPriceSchema).check(
  Schema.isBetweenLength(1, 32),
  Schema.makeFilter((entries) => entries.every(([minute], i) => i === 0 || entries[i - 1]![0] < minute), {
    expected: 'recurring P2 boundary prices in strictly increasing minute offset order',
  }),
)

const session = Schema.Struct({
  sessionDate: IsoDateSchema,
  sessionMinutes: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(60), Schema.isLessThanOrEqualTo(480)),
  ),
  symbols: Schema.Record(
    SymbolSchema,
    Schema.Struct({
      close: Schema.Finite.check(Schema.isGreaterThan(0)),
      rangeBps: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      volume: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      closingBars: Schema.optionalKey(ClosingBarsSchema),
      recurringWindowPrices: Schema.optionalKey(RecurringWindowPricesSchema),
    }),
  ),
})

export const XenonHistorySchema = Schema.Array(session).check(
  Schema.isBetweenLength(10, 20),
  Schema.makeFilter((rows) => rows.every((row, i) => i === 0 || (rows[i - 1]?.sessionDate ?? '') < row.sessionDate), {
    expected: 'completed Xenon sessions in strictly increasing date order',
  }),
)
export type XenonHistory = typeof XenonHistorySchema.Type
