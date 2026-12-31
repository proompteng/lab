import { XenonHistorySchema } from './xenon-history'
import { Schema } from 'effect'

import { PositiveMicrosSchema, Sha256Schema, UtcInstantSchema } from '../schemas'
import { JevPortfolioSchema } from './portfolio'
import { JevProtocolSchema, RetainedVisualJevProtocolSchema } from './protocol'
import { EquityShortEligibilitySchema } from '../execution/equity-short'
import { SymbolSchema } from '../schemas'
import { HftOfiQuoteBucketSchema, HftOfiTradeBucketSchema } from './hft-ofi-gate'
import { Trailing5sTradeBucketSchema } from './trade-anchored-entry'

export const JevHftOfiSymbolBucketsSchema = Schema.Struct({
  quoteBuckets: Schema.Array(HftOfiQuoteBucketSchema),
  tradeBuckets: Schema.Array(HftOfiTradeBucketSchema),
})

export const JevObservationSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-observation.v1'),
  cycleId: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  observedAt: UtcInstantSchema,
  protocol: JevProtocolSchema,
  portfolio: JevPortfolioSchema,
  equityShortEligibility: Schema.optionalKey(Schema.Record(SymbolSchema, EquityShortEligibilitySchema)),
  xenonHistory: Schema.optionalKey(XenonHistorySchema),
  xenonFilledSymbols: Schema.optionalKey(
    Schema.Array(SymbolSchema).check(Schema.isMinLength(1), Schema.isMaxLength(3), Schema.isUnique()),
  ),
  xenonFilledWaterfillQuantities: Schema.optionalKey(Schema.Record(SymbolSchema, PositiveMicrosSchema)),
  hftOfiBuckets: Schema.optionalKey(Schema.Record(SymbolSchema, JevHftOfiSymbolBucketsSchema)),
  trailing5sTradeBuckets: Schema.optionalKey(Schema.Record(SymbolSchema, Schema.NullOr(Trailing5sTradeBucketSchema))),
  manifest: Schema.Record(Schema.String, Schema.Unknown),
  rows: Schema.Struct({
    bars: Schema.Array(Schema.Unknown),
    quotes: Schema.Array(Schema.Unknown),
    trades: Schema.Array(Schema.Unknown),
  }),
})

export const RetainedJevObservationSchema = Schema.Struct({
  ...JevObservationSchema.fields,
  protocol: RetainedVisualJevProtocolSchema,
})
