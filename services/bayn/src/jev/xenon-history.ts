import { Schema } from 'effect'

import { IsoDateSchema, SymbolSchema } from '../schemas'

const session = Schema.Struct({
  sessionDate: IsoDateSchema,
  symbols: Schema.Record(
    SymbolSchema,
    Schema.Struct({
      close: Schema.Finite.check(Schema.isGreaterThan(0)),
      rangeBps: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      volume: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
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
